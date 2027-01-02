# Security Policy

## Reporting a Vulnerability

If you discover a security issue, please report it through
[GitHub's private vulnerability reporting](https://github.com/aliasunder/vault-cortex/security/advisories/new)
rather than opening a public issue.

Please include:

- A description of the vulnerability
- Steps to reproduce or a proof of concept
- The potential impact

You should receive an acknowledgment within **48 hours**. I'll work with you to
understand the issue and coordinate a fix before any public disclosure.

## Supported Versions

Only the latest release is actively maintained. If you're using an older
version, please upgrade before reporting.

| Version | Supported |
| ------- | --------- |
| Latest  | Yes       |
| Older   | No        |

## Scope

Vault Cortex is a remote MCP server that exposes an Obsidian vault over HTTPS.
The attack surface below covers the server itself — what ships in the Docker
image. Deployers bring their own TLS termination, reverse proxy, and CI/CD
pipeline; those are outside vault-cortex's scope but the reference deployment
notes below describe what the maintainer uses.

### Server attack surface

- **Authentication and authorization** — OAuth 2.1 (Authorization Code + PKCE),
  per-client secrets for clients that register (`client_secret_post`), JWT
  tokens (HS256), static bearer token fallback, all checked by Express
  middleware on every protected request. Only the maintainer's reference
  deployment adds a second check in front of it (see [Reference deployment](#reference-deployment-maintainers-iac--not-required-by-adopters))
- **Express server** — handles MCP protocol messages, OAuth flows, the
  consent page, and the owner's dashboard, which has a sign-in of its own (see
  [Dashboard](#dashboard)). On the `:remote` image it also serves the
  `/setup` sign-in page in setup mode (see
  [Setup mode](#setup-mode-remote-image))
- **Upload links** — off by default. With `UPLOAD_LINKS_ENABLED=true`,
  `PUT /upload` writes one file for whoever holds a one-time code the
  `vault_get_upload_link` tool handed a signed-in client (see
  [Upload links](#upload-links))
- **Outbound download at sign-in** — a client can name an `https` address that
  the server downloads its details from, before anyone has signed in (see
  [Client metadata documents](#client-metadata-documents))
- **SQLite** — FTS5 search index, OAuth token persistence and earlier versions
  of notes and text files. User-supplied search queries are parameterized, not
  interpolated
- **File system access** — vault reads and writes. Path traversal is blocked
  by a resolve + prefix check on every path, and hidden paths (any name
  whose first visible character is a dot, e.g. `.obsidian/`) are rejected
  for every read and write that names them. Notes and files in protected
  folders (`PROTECTED_PATHS`) can't be deleted or moved, and no note or
  file can be moved into one. The hidden-path and protected-folder checks
  both judge a path under any spelling the filesystem opens.
  `READONLY_MODE=true` removes every vault-writing tool from the server
  entirely
- **Docker image** — two targets from one Dockerfile: `local` (`:latest`,
  tini + MCP server) and `remote` (`:remote`, s6-overlay supervising
  obsidian-sync + MCP server in a single container, sharing a `/vault`
  volume at UID 1000)

### Reference deployment (maintainer's IaC — not required by adopters)

The maintainer runs the `:remote` image on AWS Lightsail behind API Gateway.
These components are part of the maintainer's deployment, not the vault-cortex
project itself — adopters may use any hosting, reverse proxy, and CI/CD setup:

- **API Gateway + Lambda authorizer** — checks bearer tokens on protected
  routes before Express. It forwards signed, deployment-bound expired JWTs so
  Express can return 401 and enforce expiry and revocation. OAuth endpoints,
  the dashboard, which signs its owner in itself, and `PUT /upload`, whose code
  is its own credential, bypass the Lambda.
- **CI/CD workflows** — GitHub Actions with OIDC AWS auth, SSH to Lightsail,
  GHCR image push
- **Port 8000 hardening (optional)** — `ORIGIN_URL` routes the gateway through
  a tunnel on the instance, `MCP_PORT_CIDRS=none` closes the port on the
  Lightsail firewall, and `BIND_ADDRESS=127.0.0.1` publishes it on loopback
  only, so interfaces the firewall does not filter, such as Tailscale, cannot
  reach it either

## Runtime Hardening

Beyond the authentication layers listed under [Scope](#scope) and the
scanners covered in [Automated Scanning](#automated-scanning) below, the
following runtime patterns address specific attack classes. See
[ARCHITECTURE.md → Data Integrity](./ARCHITECTURE.md#data-integrity) for
mechanism-level detail.

### Path traversal

- `resolveSafePath()` rejects absolute paths — every path input is
  vault-relative, so a spelling anchored at the filesystem root
  (`/vault/Note.md`) throws before any filesystem access
- Every path a client sends, and every name a tool or the PDF indexer takes
  from a listing, the search index or a link scan, is resolved then
  prefix-checked (`resolveSafePath()` and `resolveStoredPath()`) —
  `../../etc/passwd` throws before any filesystem access
- A path longer than any Linux filesystem accepts (more than 4,095 bytes)
  is refused before path resolution or a write lock sees it — a note, file
  or folder path, and the memory file name of a memory write
- A path holding a NUL character, which no file name can hold, is refused
  before any filesystem call uses it — a note, file or folder path
- Protected-path checks run on the canonical vault-relative form of the
  resolved path (`resolveVaultRelativePath()`), with a case-folded
  comparison — an aliased spelling (`\` separators,
  `X/../Protected/file.md`, or a case variant on a case-insensitive
  filesystem) cannot evade the guard
- Delete and move also judge the folders a path opens, as the filesystem
  stores them, so a spelling the filesystem matches to a protected folder is
  refused even where the case-folded comparison keeps the names apart
- Protected folders are compared in one canonical spelling, whether an
  environment variable or `.obsidian/daily-notes.json` sets them, so a
  folder configured as `./About Me` or `Area\Journal` protects `About Me`
  or `Area/Journal`. Separators, `.` segments, repeated slashes, no-break
  spaces and whitespace at either end of a name all fold to that spelling
- The `vaultFolderName` Zod schema rejects `..`, absolute paths and blank
  names in the environment settings at config parse time
- Memory file names reject `/`, `\` and hidden names; the separators would
  allow `../../outside`-style escapes from the memory directory
- The trash retention sweep deletes only files it previously recorded,
  and only inside `.trash/`. It skips with a warning, instead of
  following to a live note:
  - a recorded path that points outside `.trash/`, from a corrupted or
    hand-edited index row
  - a file reached through a folder symlink planted in `.trash/` that
    leads elsewhere

### Hidden paths

- `resolveSafePath()` also rejects any path with a segment whose first
  visible character is a dot (`.obsidian/`, `.trash/`, dotfiles) before
  filesystem access — every read, write, move, and delete refuses hidden
  paths; Obsidian ignores dot-prefixed names entirely. The refusal also
  keeps any third-party API keys community plugins store in
  `.obsidian/plugins/*/data.json` out of a compromised MCP token's reach,
  which matters in the default remote configuration, where `SYNC_CONFIGS`
  syncs community plugin settings to the server whenever the desktop pushes
  them. A visible symlink into `.obsidian/` is the exception;
  [Symlink safety](#symlink-safety) covers it.
- The hidden-path check also judges the names a path's entries are stored
  under, before the first read or write, so a spelling that a filesystem
  opens as a hidden entry is refused even when the spelling itself looks
  visible. Memory file names get the same check.
- The search index, OAuth and version history databases live outside the vault
  (the default `/data` volume), so the file tools can't reach them. The OAuth
  database stores refresh tokens keyed by an HMAC under `MCP_AUTH_TOKEN`,
  so a copy of it holds no usable credential. It also holds the name
  of the member who approved each client, beside an HMAC of that member's
  secret, never the secret itself. When `MCP_AUTH_TOKEN` has 32 characters or
  more, the database also holds an HMAC of a fixed label under that token. It
  holds none for a shorter token, because a copied database could be used to
  test guesses of it.
  Hidden-path blocking does not cover a database relocated into a
  _visible_ vault folder. There the file tools list, delete and move it like
  any other vault file, and `vault_read_file` refuses it only because a
  SQLite file holds binary data.

### Signed-in client access

A signed-in client can read, write, delete and move visible notes and files,
except that the protected folders refuse deletes and moves. `READONLY_MODE`
and `DISABLED_TOOLS` narrow that (see [Read-only mode](#read-only-mode)).
These effects are by design:

- `vault_read_file` returns any visible non-markdown file whose bytes are
  UTF-8 text, whatever its extension, so a credential kept in a visible vault
  folder (a `deploy.env` or `secrets.txt`) is readable by any signed-in client.
  A file named as an image or a PDF goes to the image or PDF reader instead.
  Hidden files such as `.env` stay refused by the hidden-path check above.
- Search indexes the first 4 MiB of each visible text file in the formats
  [ARCHITECTURE.md → Files](./ARCHITECTURE.md#files) lists (`.txt`, `.json`
  and `.yaml` among them), so `vault_search` returns snippets of a credential
  kept in one.
  `FILE_TOOLS_ENABLED=false` removes the file tools and file-content search
  together.
- On the `:remote` image, the default `SYNC_FILE_TYPES` downloads the text
  files of every device that has **Sync all other types** turned on.
  `SYNC_FILE_TYPES=image,audio,video,pdf` keeps new ones off the server.
- `vault_write_file` lets any signed-in client create or replace a visible
  non-markdown file, as `vault_write_note` does a note. That includes an
  image or PDF whose bytes the client chooses, and a script a plugin runs
  ([Templater](https://community.obsidian.md/plugins/templater-obsidian)'s
  user scripts,
  [Dataview](https://blacksmithgu.github.io/obsidian-dataview/)'s
  `dv.view()`), just as a note's `dataviewjs` block runs. A write checks only
  that an image's or PDF's bytes match the extension's format.
  `vault_move_file` can rename a file to any non-markdown extension with no
  format check; while [upload links](#upload-links) are on, a large image or
  PDF keeps an image or PDF extension.
- A delete follows the vault's "Deleted files" setting, for notes and files
  alike. Under Obsidian Sync it reaches every device, and version history,
  the server's and Sync's, is the recovery path.
- For 30 days by default, any signed-in client can read the text a note or text
  file had before a tool changed or deleted it. So a removed secret stays
  readable that long, and in `history.db` up to two days longer, unless the
  owner [deletes the versions](./deploy/remote/README.md#version-history). A
  damaged `history.db`, or another release's, stays as `history.damaged.db` that
  long after its last write, plus up to a day.
- Enough changes by one client push older versions out early.
- A move also rewrites links in other notes and canvases, those in protected
  folders included: links to the moved note or file, and links to other files
  that would otherwise start reaching the moved one.
- A client approved with a member secret has the same access as
  one approved with `MCP_AUTH_TOKEN`: member secrets tell sign-ins apart but
  do not narrow them. A member secret approves the consent page only and is
  never accepted as a bearer token. The member's name appears on the server's
  log lines for that client's requests, and `AUTHOR_PROPERTY` is a default
  the agent can override, not verified authorship. A version's client name is not
  checked either.

### Read-only mode

- `READONLY_MODE=true` hides every vault-writing tool at registration
  time — clients never see a write surface, not even to be rejected.
- `SYNC_MODE=pull-only` and `mirror-remote` (remote image) turn read-only
  mode on too, whatever `READONLY_MODE` says.
- The memory template bootstrap (the one server-initiated vault write)
  is also skipped; only infrastructure writes outside the vault (search
  index, OAuth database, the expiry of old versions) remain.
- `DISABLED_TOOLS` narrows the surface tool-by-tool — e.g. keep writes
  on but remove the delete tools. Same registration-time guarantee.
- Disabling `vault_write_note` hides `vault_restore_version` too, and disabling
  `vault_write_file` limits it to notes. Disabling `vault_read_note` or
  `vault_read_file` leaves `vault_list_versions` and `vault_read_version` on, so
  `DISABLED_TOOLS` has to name them too.
- The file tools that write, delete or move refuse a markdown note in any
  letter case, judged by the name it is stored under as well as the spelling
  sent. Disabling a note tool therefore can't be bypassed through its file
  counterpart. `vault_read_file` refuses only an exact `.md` name, so a file
  stored as `Plan.MD` reads as text.
- Cross-references in surviving descriptions and prompts are
  availability-keyed and disappear with their target. A test disables
  each tool in turn and checks that no served tool's description or
  input schema still names it.
- Unknown tool names stop the server at startup rather than silently
  disabling nothing.

### TOCTOU race prevention

- `atomicWriteFileExclusive()` creates a new note, a new file and a moved
  note with `link()` on POSIX, and `moveFile` hard-links a moved file to its
  new name, so there is no check-then-write window
- Without hard links (`WINDOWS_MODE`, or a disk such as FAT that refuses
  `link()`), the path is reserved with an `O_EXCL` create and a temp file
  holding the content is renamed over it, so a file that lands between the
  reserve and the rename is replaced
- `moveNote` and `moveFile` read and plan every rewrite before writing
  anything, and check existence inside a lock on every file the move
  touches, so no other tool call can change those files in between
- `deleteCanonicalPath` (behind `deleteNote` and `deleteAsset`) checks
  existence inside the lock — prevents racing with a concurrent patch that
  could recreate the file after unlink

### Injection

- **SQL:** all queries use parameterized statements.
  `sanitizeFtsQuery()` strips FTS5 metacharacters and the uppercase reserved words.
  `escapeLikeWildcards()` escapes `\`, `%`, `_` in LIKE clauses
- **Prompt (tag breakout):** `escapeVaultContentClosingTag()` prevents
  vault content from breaking out of the `<vault-content>` data boundary
  in assembled prompts — relevant in shared/synced vaults where
  untrusted content could reach an LLM context
- **XSS:** `escapeHtml()` on the OAuth consent page, the dashboard and the
  setup pages escapes `&`, `<`, `>`, `"` in every interpolated value (client
  name, client ID, the redirect address, member names, error messages, request
  IDs, the Obsidian account name, vault names, API error text)

### Response headers

The server, and the `:remote` image's setup mode, set these headers, and each
page adds a content policy in its HTML:

- **Framing** — every response carries `X-Frame-Options: DENY` and
  `frame-ancestors 'none'` in its `Content-Security-Policy`, so no other site
  can frame the consent page, the dashboard or the setup page
- **Injected markup** — every response also carries `base-uri 'none'` in its
  `Content-Security-Policy`, so an injected `<base>` element can't send a page's
  forms to another site. The dashboard and the setup page add
  `form-action 'self'`, so no form on them posts to another site. Both back up
  the escaping under [Injection](#injection)
- **Injected code** — every page also carries a content policy of its own, in a
  `<meta>` tag rather than a header. It names the page's one script and one
  style by their SHA-256 hash and refuses every other script and style, and
  every frame and image, so a script that got past the escaping can't read a
  typed token
- **Opener** — the dashboard and the setup page carry
  `Cross-Origin-Opener-Policy: same-origin`, so another site that opened one in
  a new tab can't later load a look-alike of its own in that tab. Browsers apply
  the header only over `https` and on `localhost`
- **Top of the page** — every response but the dashboard's carries
  `Document-Policy: force-load-at-top`, so the consent page opens at its top,
  where the app's name is. Safari ignores the header
- **Search engines** — every response carries `X-Robots-Tag: noindex`
- **Content type and referrer** — every response carries
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`, and
  none carries `X-Powered-By`
- **Caching and rewriting** — every answer from `/authorize`, `/token`,
  `/register`, `/revoke`, the consent form's `/oauth/decide` and the
  dashboard, the server's `/setup` page and every setup-mode response send
  `Cache-Control: no-store, no-transform`, which asks caches not to keep these
  answers and proxies not to rewrite them

These gaps are by design:

- **The server sends no `Strict-Transport-Security`.** The header covers every port
  of the host name, so the owner decides whether to
  [set it at their proxy](./deploy/remote/README.md#hardening-recommended).
- **The consent page carries neither `form-action` nor
  `Cross-Origin-Opener-Policy`.** With either one, browsers would stop apps from
  signing in. Without `form-action`, only the escaping stops an injected form
  there, because the page's own content policy refuses scripts, not forms.
- **The 404 for an address no route answers has Express's content policy,
  `default-src 'none'`, in place of the server's.** It is Express's built-in page,
  and the other headers still apply there.

### Data corruption prevention

- Atomic writes: temp-then-rename — readers never see partial content;
  without hard links, a newly created file can be seen empty for an instant
- Per-file mutex: three modes (serializing, fail-fast, multi-file)
  prevent concurrent writes from corrupting each other
- Properties-block guard: a write leaves the text of every property it does
  not change. A property update refuses a block it cannot merge into, and a
  write that would turn body text into a properties block the server cannot
  keep is refused, so no write silently drops a block's properties.
  `vault_update_properties` with `replace: true` discards the old block by
  design, its comments included
- Letter-case guard: a second letter-case spelling of a note, file, memory
  file or folder name is refused. A case-only rename takes the new name once
  the remote image's Sync client has dropped the old one. The local image only
  pauses 5 seconds, so a slower Obsidian app can still delete the note or file
  on every device; version history, the server's and Sync's, keeps it
- First-sync gate (remote image): the init chain runs Obsidian Sync to
  completion before the server starts, so memory bootstrap can never race an
  incoming sync
- Sync-state vault guard (remote image): the Sync client's own device
  record of locally held files is read before any sync attempt. If the
  record lists files but the vault volume has no content (notes or
  synced `.obsidian/` settings), the container refuses to start,
  preventing the sync engine from interpreting the empty vault as mass
  local deletions
- Missing-file queue (remote image): in two-way sync, the init chain queues
  each recorded file that is missing from the vault folder before the first
  sync, so the file downloads again instead of being deleted on every device
- Sync vault check (remote image): before `ob sync-setup` writes anything,
  the init chain asks the Sync client which vault it would sync into the
  vault folder. When that is a vault other than `VAULT_NAME`, or a Sync
  setup file there is not a valid setup, the container refuses to start
  rather than merge two vaults through Obsidian Sync. It checks the Sync
  setup, not which vault the files in the folder came from, so notes left in
  the folder after their vault's setup was removed still sync into
  `VAULT_NAME`'s vault
- Trash sweep identity gate: the retention sweep deletes a recorded
  `.trash/` file only while it still has the identity recorded when the
  server trashed it and has not changed since, so a different note that
  Obsidian later trashed under a recorded name is kept. It cannot catch a
  note restored by hand and trashed again within a minute, or a file
  swapped in during the instant between the check and the delete
- Earlier-version guard: while version history is on, a tool's change is refused
  when the file's current text cannot be stored first, so no tool drops a text
  without a way back. It does not cover images and PDFs, or other non-markdown
  files that are over 5 MiB or not UTF-8 text
- Memory shrink guard: refuses writes that would remove >50% of a file's
  bytes — defense-in-depth against bugs that would silently erase most of
  a memory file
- Memory idempotency guard: exact-bullet dedup prevents duplicates from
  retried writes after gateway timeouts
- Memory line-break rejection: entry, date, and section reject `\r`/`\n`
  — prevents format corruption that would evade the duplicate guard
- Content-hash gating: SHA-256 per chunk ensures only changed content
  re-embeds

### Information leak prevention

- `safeHandler()` catches all exceptions and returns the error's name and
  message, plus one remedy sentence for a raw filesystem or search-index
  error, an over-long path or a properties-block refusal — no stack traces
  reach the client
- An image sharp cannot read, a password-protected PDF, a damaged PDF,
  and a PDF reader that fails to start each return the server's own
  message; the library's error, which can quote the server's install paths,
  stays in the server log
- A Node error's paths (a filesystem failure or an invalid path argument)
  reach the client vault-relative, from tools, from `PUT /upload` and from the
  prompts' fallback messages alike, so the container's absolute path stays in
  the server log
- In-lock existence checks return the documented "note not found" error
  instead of Node's ENOENT text
- Both Express apps return exposed 4xx request-body errors with their status
  and `{"error":"request body too large"}` for oversized bodies or
  `{"error":"invalid request body"}` otherwise; a failure that no route handles
  returns 500 with `"internal server error"`. Stack traces stay in server-error
  logs

### Request bodies and log storage

- `POST /mcp` parses JSON up to 5 MB only after bearer validation, so a request
  without a valid token is refused before its body is read, and validates the
  token again once the body has arrived, so a token revoked during a slow
  upload runs nothing
- `PUT /upload` reads a body only after it has accepted the request's code
  ([Upload links](#upload-links)), refuses a declared length over the link's
  limit before reading, and stops reading once a body passes it. At most two
  bodies are held in memory at a time; a third upload is answered 503 before
  its body is read
- A `vault_list_notes` or `vault_list_files` glob in a `/mcp` request body is
  matched in a worker thread stopped after 2 seconds, so no glob can hold the
  server's main thread
- At most one glob worker per CPU core runs at a time, and never more than
  four; up to four calls per worker wait for a free worker within the same
  2 seconds, and further glob calls fail at once
- A rejected request body produces one short warning without a stack, and
  the logger caps every logged string at 256 code points (error text and
  stack traces at 4,096)
- `LOG_MAX_DAILY_MB` (25 by default) caps each day's log file; file logging
  resumes at midnight in `TZ`, and console logging continues
- Log files older than `LOG_RETENTION_DAYS` (90 by default) are pruned at
  startup and each day
- If the log file or folder cannot be written, read or pruned, file logging
  stops with one console warning and the server keeps running

### Crafted notes and files

- A link target longer than any link Obsidian writes is skipped before it is
  indexed or resolved: over 4,095 bytes unless every `..` segment comes
  first, and over 10,236 bytes in any shape. Canvas file cards and
  group backgrounds follow the same limit
- Body tags are parsed in a worker thread; a note still parsing after
  2 seconds is indexed without body tags while the server keeps answering
- Canvas groups nest only while `content nodes × groups + groups²` stays at
  most 16,000,000; a larger canvas renders flat
- Search never reads or parses a canvas over 5 MiB: it is found by its name
  only, with no text and no links
- A note's or file's embedding stops at 16,384 chunks plus its
  table-of-contents chunk, or once its chunk text reaches 50 times its
  stripped body or 50 million characters; keyword search is unaffected
- Each chunk, memory entry and search result is cut to 32,768 code points
  before the embedding model or the reranker reads it
- Chunks embed one note or file at a time, so the server holds one note's
  or file's chunks in memory at a time
- PDF text extraction (reads and indexing), PDF page rendering
  (`raw: true`) and image decoding run in one child process the server
  can lose without going down: memory limits, a 20 s deadline per
  request, and a new child for the next request after a crash or a missed
  deadline. From the server's settings, the child receives only `PATH`,
  `HOME`, `TMPDIR`, `TZ`, `LANG`, `INDEX_DB_PATH`, `OBSIDIAN_SYNC` and
  `XDG_CONFIG_HOME`, never a token.
  Its limits bound memory and time, not code execution: it runs as the
  server's user
- Image decoding uses only libvips' JPEG, PNG, GIF and WebP loaders,
  whatever a file's name; a file in another format fails as undecodable
- Index extraction stops at 4 MiB of text or 2,000 pages per PDF and
  starts after the HTTP server listens. A long PDF is read in several
  requests, each under the deadline above, and a tool read waits behind at
  most one of them

### Container hardening

- Non-root user (UID 1000 — `node` on `:latest`, `obsidian` on `:remote`)
- Root owns `/app`; the server's user cannot write the program files
- Debian programs have no setuid or setgid bits; `:remote` retains
  `s6-overlay-suexec` so s6-overlay can start its first process as root
- PID 1 init — `:latest` uses `tini`, `:remote` uses s6-overlay's `/init`;
  both forward SIGTERM for clean SQLite WAL closure
- Package-manager removal (`npm`/`npx`/`corepack`/`yarn` stripped from
  runtime in both targets)
- Multi-stage build — build deps (`python3`, `make`, `g++`) never enter
  the runtime image
- Digest-pinned base image (`node:26-trixie-slim@sha256:...`)
- Debian security fixes applied in every release build (`apt-get upgrade`)
- Graceful shutdown: SIGTERM handler drains in-flight requests (10s
  timeout) before exiting
- Loopback by default on local installs: the CLI, the local Compose file and
  the MCP Registry entry publish the server's port on the host's loopback
  address only. Remote installs publish it on every address until their owner
  [closes the port](./deploy/remote/README.md#hardening-recommended)

### Setup mode (remote image)

The `:remote` image serves a `/setup` page when it starts with no Obsidian
Sync token, or when it keeps failing to log in with the token saved on the
volume. There the owner signs in to Obsidian from the browser instead of
running `get-sync-token` on their own computer. Besides `/setup` and
`/healthz`, every path redirects a browser to `/setup` and answers any
other client with 503. The page has these protections:

- **Gated by `MCP_AUTH_TOKEN` before any upstream call** — the token is
  checked (constant-time) before the server contacts Obsidian, so the
  endpoint cannot be used to relay password guesses against Obsidian
  accounts from the server's address. The two-factor step is tied to that
  check by a random single-use id that only a token-checked sign-in
  receives
- **Rate-limited** — 5 requests per minute per client IP (an IPv6 client
  by its /56), the same limit as each OAuth endpoint
- **Credentials are never stored or logged** — the Obsidian email and
  password go to Obsidian's API once; for a two-factor account they wait
  in memory for the code (5-minute expiry, single use). No page contains
  the password, and the email appears only in the answer to a successful
  sign-in. Log lines carry the error class and the API's error text only
- **`VAULT_PASSWORD` leaves the server only as a key hash** — the page
  checks the password by sending Obsidian the same derived hash the Sync
  client sends (scrypt + HKDF over the vault's salt); the password, salt,
  and hash are never logged or rendered
- **Only the Sync token is written**, where the Sync client keeps its own
  copy (`<config home>/obsidian-headless/auth_token`, directory 0700,
  file 0600, owned by UID 1000) — the same file `ob login` writes
- **No re-entry while the full server runs** — the full server answers
  `/setup` with a page that is the same on every install, and never reads
  a form sent there. The sign-in form returns only on a later boot that
  meets the conditions above. With `OBSIDIAN_AUTH_TOKEN` set, a failed
  login stops the container and no form is served
- **Plain-HTTP warning** — the page tells the owner when it was served
  without HTTPS from a non-local address, since the form carries a password

### OAuth consent requests

`/authorize` and its consent form need no sign-in, so the server names the
destination before approval, bounds the consent requests it holds, and never
redirects on an error:

- **Disclosed before approval** — the page shows the scheme and host of the
  client's redirect address (the whole address when it has no host), which is
  where Approve sends access, and a fixed description of the grant, so the
  owner approves a named destination, never a bare client ID. For a client with
  a metadata document it also names the document's host, and says when access
  goes to an app on the owner's own computer
- **Approval buttons** — wait a moment after the page appears, and again after a
  press that came too early. Where the browser does not run the page's script, it
  sends Approve only after the person types a number that the page shows. The
  server never gets the number
- **Expire** — after 10 minutes; each new request first removes the
  expired ones
- **Size-capped** — a request that would take over 8 KB of JSON to hold is
  refused with `invalid_request`
- **Rate-limited** — `/authorize`'s rate limit ([OAuth rate
  limits](#oauth-rate-limits)) bounds how many requests each client IP can have
  held
- **Bounded in total** — at most 20,000 are held at a time. Past that, each new
  request drops the oldest, so this bound never stops anyone from starting a
  sign-in. The person whose request was dropped starts again from their app
- **Errors never redirect** — a malformed authorization request (a wrong
  `response_type`, a missing PKCE challenge, a `resource` naming another
  server, parameters over the cap), a denied consent and an unusable metadata
  document are each answered by this server, never with a redirect to the
  address the client gave, so a link or form on this server's domain cannot
  send a visitor to a site a client chose
- **Approvals name the server** — the redirect that returns the code carries the
  server's `issuer`, as its OAuth metadata states it, in `iss`
  ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)). A client that checks it
  cannot be tricked by another server it uses into sending that server a code
  this one issued (a mix-up attack)

### OAuth rate limits

`/authorize`, `/token`, `/register`, `/revoke` and the consent form
(`POST /oauth/decide`) each allow 5 requests per minute per client IP (an IPv6
client by its /56):

- **Guesses are bounded** — on the consent form, the limit bounds guesses of
  `MCP_AUTH_TOKEN` and of every member secret. The server refuses to start with
  a member secret under 32 characters, or with member secrets and an
  `MCP_AUTH_TOKEN` under 32 characters, which signs every access token
- **Only as strong as the client IP** — set `TRUST_PROXY_HOPS` and
  `TRUST_FORWARDED_HOPS` above 0 only for a proxy that writes those headers,
  and `TRUST_CDN_CLIENT_IP_HEADER` only where a CDN that overwrites
  `CDN-Client-IP` is the only way to reach the server
- **Shared by everyone at that IP** — someone who shares the owner's IP or proxy
  can keep using up the limit, and the owner can't sign in while they do; `/mcp`
  is unaffected
- **Another site's page gets a share** — a page in the owner's browser uses the
  owner's IP. The server recognizes its requests by browser headers, gives such
  pages 2 of the 5 between them, and refuses them on the consent form. The page
  can still block the owner at `/authorize`:
  - after the owner clicks on it
  - when the browser does not report the owner's click to sign in (Safari never
    does)
  - over plain http, except `localhost`

### Dashboard

`/dashboard` is for the server's owner. It lists the signed-in apps, signs them
out, and makes `MEMBER_SECRETS` entries. The same page also answers at
`/oauth/sign-ins`, which is deprecated. `SIGN_INS_PAGE_ENABLED=false` removes it,
and both addresses answer 404.

Signing in:

- **One password opens it** — `DASHBOARD_PASSWORD` when it is set, otherwise
  `MCP_AUTH_TOKEN`, compared in constant time. A member secret never does
- **A weak or shared `DASHBOARD_PASSWORD` is refused** — the server doesn't start
  with one under 32 characters, or one that equals `MCP_AUTH_TOKEN` or a member
  secret
- **Wrong passwords are limited** — 5 per minute per client IP. A right password of
  32 characters or more is never refused
- **Visitors see only the sign-in page** — at every address below `/dashboard`
- **Forms from another origin are refused** — another port of the same computer
  included

Staying signed in:

- **A sign-in ends:**
  - after 30 minutes without use, or 30 days where the owner ticked "Stay signed in
    on this browser"
  - when the owner signs out that browser, or all of them
  - with a new `MCP_AUTH_TOKEN` or `DASHBOARD_PASSWORD`, until the old value is put
    back
- **`oauth.db` holds an HMAC of the browser's session ID, never the ID** — so a
  copy of the file signs nobody in. An older copy put back in its place can sign a
  browser in again
  ([RECOVERY.md](./RECOVERY.md#auth-implications-after-any-restore))

By design:

- **`DASHBOARD_PASSWORD` keeps out only a program that can't read the server's
  settings**
- **A signed-in browser works for whoever has it** — it can sign out every app,
  those approved with a member secret included. It can't approve an app, and shows
  no secret in use. A member secret made there is shown once, neither saved nor
  logged, and opens nothing until it is in the server's settings
- **On `https`, a service on another port of the same host name can get the
  sign-in** — it is in a cookie (`Secure`, `HttpOnly`, `SameSite=Lax`), which
  browsers send to every port
- **On `http://localhost`, a program that later runs on the same port can get the
  sign-in** — it is in the browser's storage for that port

Signing an app out refuses its access and refresh tokens at once. By design it
does not reach:

- a tool call that is already running
- an upload link handed out in the 3 minutes before (see
  [Upload links](#upload-links))
- an approval from the 10 minutes before, if the app has not used it yet. Using
  it starts a new sign-in

The list holds every sign-in whose refresh token still works. An app that sends
`MCP_AUTH_TOKEN` as its bearer token has no sign-in, so it is not on the list, and
only changing the token stops it.

### MCP endpoint

- **Origin is checked** — a `/mcp` request that carries an `Origin` header
  other than `PUBLIC_URL`'s origin is refused with 403 before the token is
  checked, as the MCP Streamable HTTP specification requires. MCP clients
  send no `Origin`; a browser page on another site does, so a page cannot
  call a tool on a local install through DNS rebinding with a token it holds
- **Failed sign-ins are rate-limited only for a short token** — when
  `MCP_AUTH_TOKEN` is under 32 characters, once 30 requests with a token from
  one client IP (an IPv6 client by its /56) are answered 401 or still unanswered
  in a minute, that IP gets 429 for the rest of that minute, valid tokens
  included. A request without a token guesses nothing and is not counted. The
  server also warns at boot about a short token. A generated token (every install
  guide makes one of 256 random bits) cannot be guessed, so the limiter stays off
  and no one sharing the owner's IP or proxy can lock the owner's clients out
- **Sessions expire and stay with their sign-in** — an MCP session idle for
  24 hours closes, and the server keeps at most 300 open, closing the least
  recently used one when a new session starts; a closed session's client gets
  404 and starts a new session. A session answers only the sign-in that
  started it. Another signed-in client that learns its ID, and the same client
  after a different member approves it, get the same 404, so neither can act
  under the session's member name
- **A request without a session stays with its own sign-in** — a request of MCP
  2026-07-28 has no session to share, so it acts only under the sign-in, and
  the member name, that its own token names

### Upload links

`PUT /upload` takes no MCP access token: a link's one-time code is its only
credential, sent as `Authorization: Bearer <code>`. The route exists only while
`vault_get_upload_link` is served, so it is off by default and in
`READONLY_MODE`.

- **The code can't be guessed and isn't logged** — 256 random bits, kept only as
  a SHA-256 and logged as a 12-character prefix of that hash. It travels in a
  header, never the URL
- **Where the code goes** — the `curl` command sends it to `PUBLIC_URL`; with a
  `localhost` address, an agent on another computer sends it to whatever
  answers there on its own machine
- **What a leaked code allows** — one write of the link's path, started within
  3 minutes, up to `MAX_FILE_BYTES` for an image or PDF and 5 MB for a text
  file, with every check `vault_write_file` makes, replacing a file only if the
  link was asked for with `overwrite: true`. The code sits in the agent's
  transcript and shell history
- **Large uploads stay images or PDFs** — `vault_move_file` refuses to rename an
  image or PDF over 5 MB to an extension of another kind
- **One write, few tries** — a written file uses the link up; a third refused
  upload ends it; a code that is in use, used, expired or unknown gets one
  identical 404
- **No rate limit** — a limiter that counted requests before checking the code
  would let anyone sharing the owner's IP block valid uploads, and an
  unguessable code needs none. At most 10 links are open at once

### Client metadata documents

A client can sign in with a
[Client ID Metadata Document](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03):
its `client_id` is the `https` address of a JSON document with its name and
redirect addresses. Anyone can name an address, so the download is limited:

- **Public addresses only** (SSRF, DNS rebinding) — the server connects only to
  public IP addresses it checked, follows no redirect, and refuses the host in
  `PUBLIC_URL`
- **Small** — at most 5 KB and 5 seconds each, and `/authorize`'s rate limit
  bounds how many run
- **Quiet failures** — the page names the host, never the reason

By design:

- **Any public `https` address is accepted.** The owner decides on the consent
  page, which names the document's host and where access goes.
- **A server on the owner's own network is reachable when its address is
  public.** The certificate still has to match the name the client gave.
- **These clients have no secret.** PKCE protects the code, and a refresh token
  works once. Each sign-in is stored on its own, so a replayed refresh token
  ends that sign-in and no other.
- **Nothing is stored before approval.** A sign-in reaches `oauth.db` only after
  the owner approves it.

`CIMD_ENABLED=false` stops the download and new sign-ins of this kind. The server
accepts a sign-in already made whether the setting is `true` or `false`.

### OAuth client registrations

`/register` needs no sign-in either, so the registrations it stores in
`oauth.db` are bounded:

- **Size-capped** — a registration body over 8 KB is refused with
  `request body too large`, and a registration whose stored JSON would
  exceed 9 KB with `invalid_client_metadata`; real clients store under
  500 bytes
- **Rate-limited** — `/register`'s rate limit ([OAuth rate
  limits](#oauth-rate-limits)) bounds how fast registrations arrive
- **Swept** — a registration that has not signed in within an hour is
  deleted at the next boot or registration. Consent follows registration
  within minutes, and a consent request and an authorization code each live
  10 minutes, so a sign-in the sweep cuts off is one that started late; a
  client whose registration was swept is told at `/authorize` how to
  reconnect
- **Readable** — a registration the database cannot read back (JSON
  nested more than 1,000 levels deep) is refused with
  `invalid_client_metadata`, and boot deletes any that an earlier version
  stored and that never signed in

### Symlink safety

- Tools, listings, search and the watcher refuse links into the server's
  runtime folders (`/proc`, `/sys`, `/dev`, `/run`), data folder and, with
  Obsidian Sync, its configuration folder, or to a folder containing them.
  A server folder that contains the vault is excluded from this check.
- Hidden-name and protected-folder checks judge a symlink as the link itself.
  Reads follow other visible symlinks, and writes, moves and deletes
  follow a visible folder symlink, even into `.obsidian/`, into a protected
  folder or outside the vault, matching Obsidian.
- No tool creates a link or changes where one leads. Whoever can place one in
  the vault folder can already read and write the vault's files.
- `filterValidSymlinks()` excludes broken symlinks and symlinks to
  non-file targets from directory listings before indexing or tool output
- Bounded concurrency (16) prevents resource exhaustion on large
  directories with many symlinks

## Testing Verification

Integration tests exercise the full server stack over real HTTP on every PR —
Express, auth middleware, MCP transport, tool handlers, and vault I/O against
a real fixture vault on disk. Security-relevant coverage:

- **Auth enforcement** — both missing and invalid Bearer tokens are rejected
  before any MCP handshake
- **Config-gated surfaces** — `READONLY_MODE` hides every vault-writing tool
  at registration (verified by asserting each write tool is absent and reads
  still work); `DISABLED_TOOLS` removes exactly the named tools (verified by
  asserting survivors by name, not just count); unknown names reject the boot
- **Write mutation integrity** — each write tool (patch, replace, delete,
  move, update properties) is read back after the call to prove the mutation
  happened; a silent no-op fails the test
- **Prompt-tool coupling** — when a prompt's prerequisite tool is disabled,
  the prompt disappears from the server's prompt list

## Automated Scanning

Several scanners already run against this repository:

- **CodeQL** — static analysis on every PR and push (GitHub default setup)
- **Gitleaks** — secret detection on every PR and push to main
- **Trivy** — vulnerability scan of the Docker image: PR-built images on every
  PR (fixable CRITICAL/HIGH findings block the merge), the published GHCR
  image on pushes to main and a weekly schedule. Findings report to the
  repository's
  [Security tab](https://github.com/aliasunder/vault-cortex/security)
- **OpenSSF Scorecard** — supply-chain posture analysis, weekly and on pushes
  to main; results publish to the
  [OpenSSF API](https://api.securityscorecards.dev/projects/github.com/aliasunder/vault-cortex)
- **Dependabot** — weekly dependency update PRs for npm, GitHub Actions, and
  the Docker base image

Base-image CVEs surfaced by Trivy are typically already tracked in the
Security tab and handled through image updates. A report is still welcome if
you've found a Vault Cortex–specific exploit path for one.

## Secrets Management

How project credentials (deployment credentials, publishing tokens, the
server's own auth tokens) are handled:

- **Storage** — CI credentials live in GitHub Actions secrets; local and
  deployment credentials live in gitignored env files. Secrets are never
  committed to the repository. In the reference deployment, `MCP_AUTH_TOKEN`
  is also an SST secret and an encrypted parameter in AWS Systems Manager
  Parameter Store, the only parameter the Lambda authorizer may read. Anyone
  in that AWS account who may read the parameter can read the token.
- **Access** — the maintainer is the only person with access to project
  credentials; workflows receive only the scoped secrets they need (see
  [GOVERNANCE.md](./GOVERNANCE.md) for the full access list).
- **Rotation** — a CI credential (the Docker Hub token, a GitHub App
  key) is rotated by revoking it at its provider, issuing a replacement,
  and updating the GitHub Actions secret; the next workflow run uses the
  new value. npm and GHCR publishing hold no long-lived credential — npm
  releases use Trusted Publishing and GHCR the workflow's built-in
  token. A deployment rotates the server's own tokens (`MCP_AUTH_TOKEN`,
  `DASHBOARD_PASSWORD`, a `MEMBER_SECRETS` entry, `OBSIDIAN_AUTH_TOKEN`) by
  swapping the env value and re-creating the service so the new value is read —
  `docker compose up -d` with Compose, or the CLI's `restart` command,
  which re-creates the container (a plain `docker restart` keeps the old
  value). A removed or changed `MEMBER_SECRETS` entry revokes that
  person's sign-ins at that start. Any suspected exposure triggers
  immediate rotation.
- **The CLI's `.env`** — the `npx vault-cortex` CLI writes `.env` as a
  new file, then renames it into place, so a `.env` that is a link
  becomes a regular file. On macOS and Linux, the CLI also:
  - makes the new file readable only by its owner (mode 0600) and, under
    sudo, gives it to the user who ran sudo;
  - creates the install folder owner-only (0700) in `init`, and on macOS
    without ACL entries;
  - refuses, in every command, an install folder that another user owns,
    that every user can change, or that on macOS has (or whose `.env`
    has) an ACL entry letting others in.

  Windows has no Unix owners or mode bits, so none of these apply there.

- **The CLI's output** — the CLI shows a secret only at a terminal where no AI
  agent's environment variable is set, and never with `init --yes`. This stops a
  secret from landing in a chat or a log by accident. It is not access control:
  whoever can run the CLI can also read `.env`.
- **Enforcement** — Gitleaks scans every PR and push to main for
  committed secrets (see [Automated Scanning](#automated-scanning)).

## Release Signing

Every server release (`v*` tags) includes a signed digest file (`digests.txt`
\+ `digests.txt.sigstore.json`) containing the GHCR image manifest digests for
both the local and remote Docker targets. CLI releases (`cli-v*` tags) are npm
packages and do not include container digests. Signatures use
[Sigstore cosign](https://docs.sigstore.dev/) keyless signing — no long-lived
keys; the signing identity is the GitHub Actions OIDC token, and each signature
is recorded in Sigstore's public transparency log
([Rekor](https://docs.sigstore.dev/logging/overview/)).

To verify a release's digest file:

```bash
gh release download v0.38.0 --pattern 'digests.txt*'

cosign verify-blob \
  --bundle digests.txt.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/aliasunder/vault-cortex/\.github/workflows/manual_release\.yml@.*$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  digests.txt
```

Then confirm the image you pulled matches a signed digest:

```bash
docker inspect --format='{{index .RepoDigests 0}}' ghcr.io/aliasunder/vault-cortex:v0.38.0
# Compare the sha256:... with the digests.txt line for the same tag:
# :v0.38.0 is the local target, :v0.38.0-remote the remote target
```
