# Remote Quickstart (Obsidian Sync)

Run Vault Cortex on a VPS with Obsidian Sync for remote access from any device.
Your vault stays in sync; MCP tools work from Claude Desktop, Claude Code,
claude.ai, or any MCP client — anywhere. (Vault on this machine and no
Obsidian Sync? Use the [local quickstart](../local/) instead.)

Everything runs in **one container**: the `vault-cortex:remote` image bundles
the Obsidian Sync process and the MCP server, supervised together so both
restart automatically
([how the container is put together →](../../ARCHITECTURE.md#container-startup)).

The CLI, the Compose file and the spelled-out `docker run` commands below all
set the same restart policy, log rotation and health check. Podman or any OCI-compatible container runtime works in place of
Docker. A hosting platform that allows only one volume runs the same image with
everything on that volume, as **Single persistent volume** under
[Setup](#setup) describes.

Want an AI agent to lead you through this? Paste this into an agent that can run
commands on your computer:

```text
Install Vault Cortex for me on my own server. Download this guide with curl, read all of it, then follow it: https://raw.githubusercontent.com/aliasunder/vault-cortex/main/llms-install.md
```

**Contents** — [Prerequisites](#prerequisites) · [Setup](#setup) · [HTTPS access](#https-access) · [Sign in](#sign-in-to-obsidian-sync) · [Connect](#connect-your-mcp-client) · [Verify](#verify) · [Monitoring](#monitoring) · [Updating](#updating) · [Restart](#restart) · [Stop](#stop) · [More than one vault](#run-more-than-one-vault) · [Memory](#memory) · [File Tools](#file-tools) · [Upload links](#upload-links) · [Read-only](#read-only-mode) · [Keep folders off](#keep-folders-off-the-server) · [Deleting](#deleting-notes-and-files) · [Version history](#version-history) · [Daily Notes](#daily-notes) · [Config](#configuration) · [Hardening](#hardening-recommended) · [Other languages](#search-in-another-language) · [Reranking](#rerank-in-another-language) · [Dashboard](#vault-cortex-dashboard) · [Signed-in apps](#signed-in-apps) · [Sharing](#sharing-a-vault-with-several-people) · [Troubleshooting](#troubleshooting)

## Prerequisites

- A VPS or cloud server from any provider ([AWS Lightsail](https://aws.amazon.com/lightsail/), DigitalOcean, Hetzner) with [Docker](https://docs.docker.com/engine/install/)
  installed (Ubuntu/Debian: `curl -fsSL https://get.docker.com | sh`)
- Memory:
  - 2 GiB handles semantic search for a typical vault
  - 4 GiB adds headroom for larger vaults
  - keyword-only search (`EMBEDDING_ENABLED=false`) fits in less
- An [Obsidian Sync](https://obsidian.md/sync) subscription ($4 USD/mo)
- A domain name or public IP address for your server

## Setup

Set up an [HTTPS access](#https-access) option before running the CLI,
because the CLI asks for the public URL that option gives you. To try the
server without HTTPS, answer `http://localhost:8000` and follow
[Direct access](#direct-access-testing-only).

```bash
npx vault-cortex@latest init --mode remote
```

The CLI asks for that public URL, then offers to sign in to your Obsidian
account and [capture the Sync token](../../cli/#get-sync-token) for you, so
you can pick the vault from your account's list. For an encrypted vault it
also asks for the password. It then offers the optional settings, including
the sync direction. The CLI writes the config files and the MCP token
(`MCP_AUTH_TOKEN`) to a new `vault-cortex` folder, starts the server and
prints the token with the steps to connect an app
([CLI reference →](../../cli/)).

<details>
<summary><strong>Don't have Node.js installed?</strong></summary>

The CLI needs Node.js >= 22.12 (the server itself runs in Docker). On Ubuntu/Debian:

```bash
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt-get install -y nodejs
```

</details>

<details>
<summary><strong>Manual setup</strong> (no Node.js needed)</summary>

**1. SSH into your server** and create a working directory:

```bash
mkdir -p /opt/vault-cortex && cd /opt/vault-cortex
```

**2. Download the quickstart files:**

```bash
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/remote/docker-compose.yml
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/remote/.env.example
```

Or clone the repo and `cd deploy/remote`.

**3. Create your `.env` file:**

```bash
cp .env.example .env
```

**4. Generate your Obsidian Sync token** (one-time):

If you have Node.js >= 22.12 on this machine, the CLI signs in to your
Obsidian account and saves the token as `OBSIDIAN_AUTH_TOKEN` in that `.env`:

```bash
npx vault-cortex@latest get-sync-token --dir .
```

If `init` set up your install, give its folder in place of `.`; it is
`./vault-cortex` by default.

Without Node.js, run the helper in a throwaway container — it prints the token
for you to paste into `.env` and exits; nothing stays running:

```bash
docker run --rm -it --entrypoint get-sync-token \
  ghcr.io/aliasunder/vault-cortex:remote
```

Or leave `OBSIDIAN_AUTH_TOKEN` blank in `.env` and sign in through the
`/setup` page after starting the container. The server passes that sign-in
to Obsidian and keeps only the Sync token Obsidian returns
([Sign in to Obsidian Sync](#sign-in-to-obsidian-sync) walks through it).
Configure [HTTPS access](#https-access) first, since the sign-in form
sends your Obsidian password to the server.

**5. Fill in these values:**

| Variable              | Value                                                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_AUTH_TOKEN`      | Generate with `openssl rand -hex 32`                                                                                                                                                                     |
| `PUBLIC_URL`          | Your server's public base URL, e.g. `https://vault.example.com` — no `/mcp` at the end; it's appended automatically, and clients connect at `<PUBLIC_URL>/mcp` (see [HTTPS access](#https-access) below) |
| `OBSIDIAN_AUTH_TOKEN` | From step 4, or empty to sign in through the `/setup` page after starting                                                                                                                                |
| `VAULT_NAME`          | Your exact Obsidian vault name (case-sensitive)                                                                                                                                                          |

**6. Start the server:**

```bash
docker compose up -d
```

No Compose? The **docker run (no Compose)** block below starts the same
server directly.

If you set `OBSIDIAN_AUTH_TOKEN`, first start pulls the image, logs in to
Obsidian Sync, and syncs your vault from Obsidian's servers — a minute or
two for a small vault, two to three minutes for a few thousand notes, longer
for a large vault. The MCP server waits for that sync to
finish before starting, so it begins with your full vault, memory files
included. If you left the token empty, the container starts in setup mode
and serves the `/setup` sign-in page instead
([Sign in to Obsidian Sync](#sign-in-to-obsidian-sync)); after you sign in
there it restarts and performs this first sync.

On a brand-new setup with the default two-way sync, a first sync that can't
complete stops the server instead of starting it with an incomplete vault,
and Docker retries automatically. With `SYNC_MODE` set to `pull-only` or
`mirror-remote`, the server starts anyway and keeps retrying the downloads.

**docker run (no Compose):** The command the CLI runs for you, spelled out —
for when you have neither Node.js nor Compose, invoke a different runtime
directly (swap `docker` for `podman` or `nerdctl`), or want the raw
invocation for your own automation. The same `.env` file works, and the
flags mirror the Compose file, volume names included, so your data carries
over if you ever switch between methods. The command's `-p 8000:8000`
publishes on every address, so `BIND_ADDRESS` in `.env` has no effect here.
For a server behind a tunnel or reverse proxy, pass `-p 127.0.0.1:8000:8000`
instead, or use the CLI or Compose, which read `BIND_ADDRESS`:

```bash
docker run -d --name vault-cortex \
  --hostname vault-cortex \
  --env-file .env \
  -v vault-cortex_vault_data:/vault \
  -v vault-cortex_mcp_data:/data \
  -v vault-cortex_obsidian_config:/home/obsidian/.config \
  -p 8000:8000 \
  --restart unless-stopped \
  --health-cmd "node -e \"fetch('http://127.0.0.1:8000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
  --health-interval 15s --health-timeout 5s --health-retries 5 \
  --health-start-period 180s \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  ghcr.io/aliasunder/vault-cortex:remote
```

Keep a copy of the command with your own values, because updating the server or
changing `.env` means running it again.

</details>

<details>
<summary><strong>Single persistent volume</strong> (Railway, Render)</summary>

Container hosting platforms that allow one volume per service can't attach
the three mounts the Compose file and `docker run` command use. Mount the one
volume anywhere and set `STORAGE_ROOT` to the same path — the container keeps
the vault, the search index and its models, Obsidian Sync state, and log files under that
directory
([how the paths are laid out →](../../ARCHITECTURE.md#single-volume-layout)).

Single-volume mode is set up with `docker run`, using the same `.env` file,
or in a hosting platform's environment settings. Three things to know:

- The CLI's `init` cannot create this layout.
- The command sets `LOG_DIR` with its own `-e` flag, because the
  `.env.example` value, `/data/logs`, falls outside the volume, so a `LOG_DIR`
  in `.env` has no effect here.
- As with the three-volume command, this command's `-p 8000:8000` publishes
  on every address and ignores `BIND_ADDRESS`, so behind a tunnel or reverse
  proxy pass `-p 127.0.0.1:8000:8000` instead.

On a plain Docker host the complete command is:

```bash
docker run -d --name vault-cortex \
  --hostname vault-cortex \
  --env-file .env \
  -e STORAGE_ROOT=/persist \
  -e LOG_DIR=/persist/data/logs \
  -v vault-cortex_storage:/persist \
  -p 8000:8000 \
  --restart unless-stopped \
  --health-cmd "node -e \"fetch('http://127.0.0.1:8000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
  --health-interval 15s --health-timeout 5s --health-retries 5 \
  --health-start-period 180s \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  ghcr.io/aliasunder/vault-cortex:remote
```

Render and Railway have ready-made setups that use this mode:
[`deploy/render/`](../render/) and [`deploy/railway/`](../railway/).

On another hosting platform, set the same variables in the service's
environment settings. Restarts, health checks, and log rotation come from
the platform. Three things to know:

- **`PUBLIC_URL`** — on Render and Railway it can stay unset; the container
  fills it in from the platform's own address variable
  (`RENDER_EXTERNAL_URL` or `RAILWAY_PUBLIC_DOMAIN`). Elsewhere, set it.
- **`LOG_DIR`** — left unset, the container keeps 90 days of log files on
  the volume; the platform's own log viewer usually keeps only the last 7
  days on hobby plans (Railway and Render both do). Set `LOG_DIR=none` to
  keep logs in the platform viewer only.
- **PID 1** — the image's own entrypoint must be the container's first
  process, or the container exits at startup. Leave any start-command
  override empty, and pick a platform that does not wrap containers in its
  own init process.

</details>

## HTTPS access

MCP clients need to reach your server over HTTPS. Pick one option — they can
also be combined (e.g. API Gateway adding an independent auth check in front
of a Cloudflare Tunnel that keeps every port closed):

| Option                                                      | Cost                          | Domain needed       | Ports open on your server |
| ----------------------------------------------------------- | ----------------------------- | ------------------- | ------------------------- |
| [Cloudflare Tunnel](#cloudflare-tunnel-no-open-ports--free) | Free                          | Yes (on Cloudflare) | None                      |
| [API Gateway](#api-gateway-aws--no-domain-needed)           | Free tier covers personal use | No                  | 8000 (see the recipe)     |
| [Reverse proxy](#reverse-proxy-requires-a-domain)           | Free (Caddy/nginx)            | Yes                 | 443                       |
| [Direct access](#direct-access-testing-only)                | Free                          | No                  | 8000 (testing only)       |

Set `PUBLIC_URL` to the `https` address your option gives you, scheme and host
only, such as `https://vault.example.com`. Clients sign in through exactly this
address, so a mismatch fails the sign-in. Leave `/mcp` off: the server adds it,
and refuses to start on an address with a path.

> **Just trying it out?** Start with [direct access](#direct-access-testing-only)
> to confirm everything works, then come back and set up HTTPS.

### Cloudflare Tunnel (no open ports — free)

Lets clients reach your server without opening any ports — the tunnel is an
encrypted connection your server makes outward to Cloudflare, and traffic
flows back through it instead of arriving directly. Requires a
[Cloudflare account](https://dash.cloudflare.com/sign-up) (free) with a
domain using Cloudflare's nameservers.

Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/create-remote-tunnel/)
on your server, create a tunnel in the
[Cloudflare dashboard](https://dash.cloudflare.com/) (Networking → Tunnels), and
point it at `http://localhost:8000`. Set `PUBLIC_URL` to the tunnel URL
(e.g. `https://vault.yourdomain.com`) in `.env`.

Once the tunnel is working, stop publishing port 8000 to the internet, as
[Close port 8000](#hardening-recommended) describes. The tunnel runs on the
same machine and reaches `localhost:8000`, so nothing else needs the port.
Then set `TRUST_PROXY_HOPS=1`, which lets OAuth rate limiting tell clients
apart. Without it, they all share one budget and reach the limit sooner (see
**"Too many requests"** under [Troubleshooting](#troubleshooting)). Set it only
once the port is closed, because while the port stays open, anyone reaching it
directly can write their own `X-Forwarded-For` header and pick their own
rate-limit budget.

### API Gateway (AWS — no domain needed)

AWS API Gateway gives you an HTTPS address immediately — no domain, no
certificate to manage (it handles TLS in front of your server). You get an
HTTPS URL like:

```text
https://<id>.execute-api.<region>.amazonaws.com
```

HTTP API pricing is $1.00 USD per million requests with a free tier of 1M
requests/month for 12 months — effectively free for personal use.

Create an HTTP API in API Gateway with a route that proxies to
`http://<your-server-ip>:8000/{proxy+}`. Set `PUBLIC_URL` to the API Gateway
URL in `.env`, and leave `TRUST_PROXY_HOPS` and `TRUST_FORWARDED_HOPS` at
their default of `0` while port 8000 is reachable from the internet, because
anyone reaching the port directly could write a `Forwarded` or
`X-Forwarded-For` header and pick their own OAuth rate-limit budget. Until
the gateway is the only way in, every visitor shares one budget, so one
client's burst of sign-ins can block another's for a minute. The project's
[full cloud deployment](../../DEPLOY.md) closes port 8000 behind a locked
tunnel, then sets `TRUST_FORWARDED_HOPS=1` and adds a Lambda authorizer as
an extra auth layer.

### Reverse proxy (requires a domain)

Use [Caddy](https://caddyserver.com/) or nginx with a domain and TLS
certificate. Caddy handles TLS automatically. Port 443 stays open on your
server's firewall — the proxy receives traffic directly, so your server
stays reachable from the internet, whereas a tunnel needs no inbound ports
at all once port 8000 is closed:

```caddy
vault.yourdomain.com {
    reverse_proxy localhost:8000
}
```

Set `PUBLIC_URL` to `https://vault.yourdomain.com` in `.env`.

The proxy runs on the same machine and reaches `localhost:8000`. Then:

1. Stop publishing port 8000 to the internet, as
   [Close port 8000](#hardening-recommended) describes. While the port stays
   open, anyone reaching it directly can write their own `X-Forwarded-For`
   header and pick their own rate-limit budget.
2. Set `TRUST_PROXY_HOPS=1`, which lets OAuth rate limiting tell clients
   apart. Without it, they all share one budget and reach the limit sooner (see
   **"Too many requests"** under [Troubleshooting](#troubleshooting)). It needs a
   proxy that adds the address each request came from to `X-Forwarded-For`. Caddy's
   `reverse_proxy` does; nginx does only with
   `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` in its
   `location` block, and otherwise passes a client's own header through.

### Direct access (testing only)

Connect at `http://<your-server-ip>:8000`, without TLS. Your token travels
unencrypted, so use this only for a short test, best on a private network.

1. Set `PUBLIC_URL` to `http://localhost:8000`, with your own port if you
   changed it.
2. Open the port in your provider's firewall.
3. Send the token in a header, because clients refuse OAuth over `http` to
   another computer. For Claude Code:

   ```bash
   claude mcp add --scope user --transport http vault-cortex http://<your-server-ip>:8000/mcp --header "Authorization: Bearer <your-MCP_AUTH_TOKEN>"
   ```

The CLI's printed commands use `http://localhost:8000`, which works only on the
server itself. From another computer, use the command in step 3 with your
server's address.

Claude's "Add custom connector" dialog (claude.ai and Claude Desktop) only
accepts `https` URLs. Claude Desktop can connect through the
[mcp-remote](https://github.com/geelen/mcp-remote) stdio bridge: use the
[local guide's config](../local/#claude-desktop) with
`http://<your-server-ip>:8000/mcp`, and add `"--allow-http"` to its `args`.

## Sign in to Obsidian Sync

Skip this section if you set `OBSIDIAN_AUTH_TOKEN` — the container signed
in with it at first start.

If you left it empty, the container is running in setup mode and serves a
sign-in page until you connect it to Obsidian Sync. Do this over the
[HTTPS access](#https-access) you just set up — the sign-in form sends
your Obsidian password to the server.

With [direct access](#direct-access-testing-only), don't use this page, because
your password would cross the network unencrypted. Get a token as step 4 of
**Manual setup** under [Setup](#setup) shows instead, check that it is set as
`OBSIDIAN_AUTH_TOKEN` in `.env`, and apply the edit as the
**Changed `.env`?** note under [Restart](#restart) says.

![The Connect Obsidian Sync setup page with MCP token, email, and password fields](../img/setup-sign-in.jpg)

1. **Open the setup page**: visit your `PUBLIC_URL` in a browser — the
   server sends your browser straight to the sign-in page. (Adding
   `/setup` to the address goes to the same place.)
2. **Paste your `MCP_AUTH_TOKEN`** from `.env` in the token field. If you set up
   with the CLI, `npx vault-cortex@latest get-auth-token` shows it too: run it
   on the server, from the folder you ran `init` in.
3. **Enter your Obsidian account email and password.** If you use
   two-factor authentication, the page asks for the code on the next step.

   ![Two-factor code page with a single code field and Verify button](../img/setup-2fa.jpg)

4. **Wait for "Your vault is ready."** The server signs in, validates your
   vault settings, writes the token, and restarts to download your vault
   and build the search index. A vault of a few thousand notes takes two to
   three minutes; a large vault can take longer.

   Keep the page open. It updates by itself when the server is ready. Until
   then, a reload shows an error, but the setup goes on. If you close the
   page, open `<PUBLIC_URL>/setup` later: it says "Already set up" once the
   server is ready.

If the sign-in fails, see **The `/setup` page shows an error after signing
in** under [Troubleshooting](#troubleshooting).

Once the page shows your MCP URL, the server is live and ready to connect.

## Connect your MCP client

### OAuth (Claude Desktop, Claude Code, Claude Mobile, claude.ai)

These steps need an `https` address. With
[direct access](#direct-access-testing-only), connect as that section shows.

They also need the server's token, `MCP_AUTH_TOKEN` in `.env`. If you set up with
the CLI, this command shows it, with the server's address. Run it on the server,
from the folder you ran `init` in:

```bash
npx vault-cortex@latest get-auth-token
```

Add a remote MCP server with URL `<PUBLIC_URL>/mcp`. Leave OAuth Client ID and
Secret empty — dynamic registration handles it. A consent page opens in your
browser; enter your `MCP_AUTH_TOKEN` to approve. The client receives a JWT
access token (6h) with automatic refresh (60-day sliding window). On
claude.ai, add the server under Settings → Connectors → **Add custom
connector**; the connector then works in the Claude mobile app too.

For Claude Code, add the server, then sign in, which opens the consent page:

```bash
claude mcp add --scope user --transport http vault-cortex <PUBLIC_URL>/mcp
```

```bash
claude mcp login vault-cortex
```

`--scope user` registers the server for every project; omit it to scope it to the
current directory only.

### Static bearer token (CLI tools, curl)

With [direct access](#direct-access-testing-only), use
`http://<your-server-ip>:8000` in place of `<PUBLIC_URL>`:

```bash
curl -i -H "Authorization: Bearer <your-MCP_AUTH_TOKEN>" <PUBLIC_URL>/mcp
```

The first line shows the status. `405` means the token was accepted (MCP
clients use `POST`), and `401` means it was not.

## Verify

Run these on your server:

```bash
# Health check (no auth):
curl http://localhost:8000/healthz
# → {"ok":true}

# One log stream for both processes — MCP server lines are structured
# JSON; init-chain lines carry an [obsidian-sync] or [vault-cortex] prefix
# and the ongoing sync output is plain text:
npx vault-cortex@latest logs   # set up with the CLI (run from your init directory)
docker logs vault-cortex       # Compose or docker run
# Sync output only: docker logs vault-cortex 2>&1 | grep -v '^{'
```

Once [HTTPS access](#https-access) is set up, the same health check works
from any device: `curl <PUBLIC_URL>/healthz`.

## Monitoring

```bash
# Follow the container logs (sync + MCP server) until ctrl-C:
npx vault-cortex@latest logs --follow   # set up with the CLI
docker logs -f vault-cortex             # Compose or docker run

# Container status — "healthy" tracks the MCP server's /healthz:
docker ps
```

Log files pause at `LOG_MAX_DAILY_MB` (25 MB per day by default), while the
container log continues. If `file_logging_stopped` appears in the container log (`docker logs`), free disk space
or fix folder access, then [restart the container](#restart) to resume file logging.

## Updating

Update with the same method you set up with — each one manages the container
independently.

**Set up with the CLI?**

```bash
npx vault-cortex@latest upgrade
```

Run it from the same directory where you ran `init` — it pulls the new image
and re-creates the container for you. Nothing is deleted — see
[`upgrade`](../../cli/#upgrade) in the CLI reference for what's preserved
and the `--dir` flag.

**Set up with Docker Compose?** Compose does **not** pull new images on
`up`, so pull explicitly:

```bash
docker compose pull && docker compose up -d
```

**Set up with `docker run` (no Compose)?** Do manually what `upgrade` does —
pull the new image, remove the container, then re-run the `docker run`
command from [Setup](#setup):

```bash
docker pull ghcr.io/aliasunder/vault-cortex:remote
docker rm -f vault-cortex
```

Named volumes persist across updates — no re-sync, no device re-registration,
and unchanged notes are not re-embedded.

## Restart

A restart runs a catch-up sync, then the server's startup: the server recreates
the memory template files if the memory folder is missing (skipped when
`MEMORY_ENABLED=false` or the server is [read-only](#read-only-mode)) and
brings the search index up to date with the vault, including notes changed
while it started. The command is the same for every setup method:

```bash
# Sync and the MCP server both restart:
docker restart vault-cortex
```

> **Changed `.env`?** A restart does **not** re-read `.env` — the container
> has to be re-created:
>
> - **CLI:** run [`npx vault-cortex@latest restart`](../../cli/#restart).
>   [`upgrade`](../../cli/#upgrade) also applies `.env` edits, and pulls the
>   latest image on the way.
> - **Compose:** run `docker compose up -d`, which re-creates services whose
>   configuration changed. If your `docker-compose.yml` has no `env_file: .env`
>   line, first add it above `environment:`, and `STORAGE_ROOT: ""` under
>   `environment:`. Without that line, a setting the file doesn't name never
>   reaches the container, and no message says so.
> - **`docker run`,** with three volumes or one: remove the container
>   (`docker rm -f vault-cortex`) and re-run the command from [Setup](#setup).

The container also restarts automatically on crash (`restart: unless-stopped`
policy), Docker daemon restart, or system reboot.

## Stop

```bash
# Stop and remove the container (data persists in Docker volumes):
npx vault-cortex@latest down   # set up with the CLI
docker compose down            # Compose
docker rm -f vault-cortex      # docker run

# Stop and delete all volumes. The vault re-syncs on next start and the index
# rebuilds, but the earlier versions of your notes are gone (remove and re-add the
# server in each MCP client after):
docker rm -f vault-cortex && docker volume rm vault-cortex_vault_data \
  vault-cortex_mcp_data vault-cortex_obsidian_config                     # set up with the CLI, or docker run
docker compose down -v                                                   # Compose
docker rm -f vault-cortex && docker volume rm vault-cortex_storage       # single volume

# Stop without removing (any setup method; docker start resumes):
docker stop vault-cortex
```

> **Never delete only the vault.** The server's Sync setup, in the
> `vault-cortex_obsidian_config` volume or the `config` directory of a single
> volume, holds the record of the files it has synced. If you delete the vault
> and keep the Sync setup, the container refuses to start, because two-way sync
> could delete your notes from every connected device.
>
> - **To start fresh,** delete everything together with the commands above,
>   then start the container. If you signed in on the `/setup` page,
>   [sign in there again](#sign-in-to-obsidian-sync). The server then downloads
>   the vault from Obsidian Sync.
> - **To restore a backup,** restore the vault and the Sync setup from the
>   same one. An older vault next to a newer Sync setup uploads old versions
>   of your notes over newer ones, which you would then have to recover from
>   Obsidian Sync's version history.

**Set up with the CLI?** Start again any time with
`npx vault-cortex@latest start` — your saved settings are reused
([`down`](../../cli/#down) · [`start`](../../cli/#start) in the CLI
reference). Otherwise, start again with `docker compose up -d`, or with the
`docker run` command from [Setup](#setup). A container you only stopped
resumes with `docker start vault-cortex`.

## Run more than one vault

Each vault gets its own install, with its own folder, `.env`, container,
volumes, port, Obsidian Sync device and connector. Give every install after
the first its own `INSTANCE_NAME` before its first start. Docker uses that
name for the install's container and volumes (`<name>_vault_data`,
`<name>_mcp_data` and `<name>_obsidian_config`); the first install keeps the
default, `vault-cortex`. A second vault must never use the first install's
volumes: the container refuses to start rather than merge the two vaults (see
[Another vault's Sync setup](#another-vaults-sync-setup)).

**Set up with the CLI?** Start Docker, so `init` can check which names and
ports are in use. Then, from the folder you ran `init` in the first time, run it again
with a new `--dir`:

```bash
npx vault-cortex@latest init --mode remote --dir ./vault-cortex-work
```

When this server already has a `vault-cortex` container or volumes, `init`
asks for the new install's name and port, for example `work` and `8001`. It
suggests the first port no other container uses. Then pass the same `--dir`
to every command for that install:

```bash
npx vault-cortex@latest upgrade --dir ./vault-cortex-work
npx vault-cortex@latest logs --dir ./vault-cortex-work
```

**Set up with Docker Compose?** Set up a new folder as in **Manual setup**
under [Setup](#setup), with its own `MCP_AUTH_TOKEN`, `VAULT_NAME` and
`PUBLIC_URL`. In its `.env`, also set a new `INSTANCE_NAME` (see
[Configuration](#configuration)) and a free `PORT`. Run each install's
`docker compose` commands from its own folder.

**Set up with `docker run` (no Compose)?** Set up a new folder with its own `.env` as
above, but keep `PORT` at `8000`. With `docker run`, `PORT` is the port the
server listens on inside the container, and the command's `-p` mapping and
health check both expect `8000`. Then run the command from [Setup](#setup)
with `vault-cortex` replaced by the new name in `--name`, `--hostname` and the
volume names, and with the new host port on the left of `-p` (`-p 8001:8000`).

For each install:

- **Give it its own address.** In your [HTTPS access](#https-access) setup,
  route a separate address to its port, and use that address as its
  `PUBLIC_URL`:
  - Cloudflare Tunnel: add a public hostname that points at
    `http://localhost:8001`.
  - API Gateway: create another HTTP API that proxies to
    `http://<your-server-ip>:8001/{proxy+}`.
  - Reverse proxy: add a site block for another domain with
    `reverse_proxy localhost:8001`.
  - Direct access: `PUBLIC_URL=http://localhost:8001`, and clients connect to
    `http://<your-server-ip>:8001/mcp` with the token in a header, as
    [Direct access](#direct-access-testing-only) describes.
- **Connect it as its own server** in your MCP client, under its own name.
  For Claude Code:
  `claude mcp add --scope user --transport http work <PUBLIC_URL>/mcp`, then
  `claude mcp login work`.
- **Update and restart it on its own:**
  - With the CLI: `npx vault-cortex@latest upgrade --dir ./vault-cortex-work`
    to update, or `npx vault-cortex@latest restart --dir ./vault-cortex-work`
    to restart.
  - With Compose: `docker compose pull && docker compose up -d` in its folder.
  - With `docker run`: the steps under [Updating](#updating), using its name.
- **Use its name in `docker` commands.** The commands in this guide that name
  the container or its volumes (`docker logs vault-cortex`,
  `docker restart vault-cortex`, `docker rm -f vault-cortex`,
  `vault-cortex_vault_data`) take the install's name instead, for example
  `docker logs work`.

**Lost track of an install?** `npx vault-cortex@latest list` shows every
install on this server with its name, state and port, and the folder of each
one set up with the CLI or Compose.

### Another vault's Sync setup

The container keeps an Obsidian Sync setup in its `obsidian_config` volume,
or the `config` directory of a single volume. That setup is the record of
which vault in your account it syncs. When that setup is for a different vault
than `VAULT_NAME`, the container stops before it syncs or changes anything,
because starting would merge the two vaults' notes through Obsidian Sync.
`docker logs` then shows:

```text
[obsidian-sync] ERROR: This install is set up to sync a different vault than VAULT_NAME.
[obsidian-sync] VAULT_NAME is 'Work' (<vault ID>), but its Sync setup is for 'Personal' (<vault ID>).
```

It usually means `VAULT_NAME` was changed, or a second install is using the
first one's volumes. To see which vault's notes this install holds, list the
files and folders at the top of its vault:

```bash
docker run --rm -v vault-cortex_vault_data:/vault \
  --entrypoint ls ghcr.io/aliasunder/vault-cortex:remote /vault
```

With a single volume (`STORAGE_ROOT`), mount `vault-cortex_storage:/persist`
instead and list `/persist/vault`.

Then fix it one of these ways:

- **`VAULT_NAME` is a mistake:** set it back and re-create the container. The
  **Changed `.env`?** note under [Restart](#restart) gives the command for
  each setup method.
- **You want to sync both vaults:** set this install's `VAULT_NAME` back, and
  give the second vault its own install, as described above. On Render or
  Railway, deploy it as a separate service.
- **You want this install to sync the new vault instead:** delete all of its
  volumes together (the **Stop and delete all volumes** commands under
  [Stop](#stop)), then start it again. If you signed in on the `/setup` page,
  [sign in there again](#sign-in-to-obsidian-sync). The container then downloads
  the new vault like a first start, and the old vault stays in Obsidian Sync.
  Deleting the volumes also deletes the earlier versions of the old vault's notes
  and the server's record of signed-in clients, so remove and re-add the server
  in each MCP client. Deleting only `obsidian_config` would upload the old
  vault's notes, which are still in the vault volume, into the new one. On
  Render or Railway, follow the **This install is set up to sync a different
  vault** entry under Troubleshooting in the
  [Render](../render/#troubleshooting) or
  [Railway](../railway/#troubleshooting) guide.
- **You re-created the same vault in Obsidian**, the second log line ends
  with "which is no longer in your account", and the command above lists that
  vault's notes: remove only the old setup folder the log names, then
  start the container:

  ```bash
  docker run --rm -v vault-cortex_obsidian_config:/home/obsidian/.config \
    --entrypoint rm ghcr.io/aliasunder/vault-cortex:remote \
    -r /home/obsidian/.config/obsidian-headless/sync/<old vault ID>
  ```

  With a single volume (`STORAGE_ROOT`), mount `vault-cortex_storage:/persist`
  instead, and remove the full path the log names, which starts with
  `/persist/config`.

A **WARNING** that the install "also holds Sync setups for other vaults"
means the container started, because it uses the right vault, but the Sync
client would use one of those setups if this vault's setup were removed.
Remove each one's folder with the same command, using the vault ID from the
warning.

An **ERROR** that "a Sync setup file here is not a valid setup" means the
Sync client can't read the file the log names and would ignore it. That file
may be another vault's setup, whose notes are in this install's vault. List the
vault with the `ls` command above. If it shows `VAULT_NAME`'s notes, remove the
folder that holds the file with the `rm` command above, using that folder's name
in place of `<old vault ID>`. Otherwise delete all of the install's volumes, as
in the fix for syncing the new vault instead.

An **ERROR** that "the Sync client could not read its own setup" means the
Sync client's answer about which vault it syncs failed or named no vault, so
the container stopped before syncing any notes. Restart it. If the error
comes back and the lines just above it hold a message from the Sync client,
that message says why.

## Memory

The memory layer is enabled by default. Set `MEMORY_ENABLED=false` in your
`.env` to disable it — memory tools are hidden, no files are created, and the
server runs without it.

When enabled, the server creates a memory folder (default: `About Me/`) with
starter template files on first startup, and agents grow it from there. A
[read-only](#read-only-mode) server creates no folder. See
[Memory](../../README.md#memory) in the main README for how the layer works,
and [templates/memory](../../templates/memory/README.md) for the file format.

## File Tools

File tools (`vault_read_file`, `vault_write_file`, `vault_delete_file`,
`vault_move_file`, `vault_list_files`) are enabled by default. Set
`FILE_TOOLS_ENABLED=false` in your `.env` to hide them and leave file content
out of search, or
`DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` to keep
reading files but turn off writing, deleting and moving them.

Obsidian syncs CSV, JSON, TXT, HTML and script files only to devices that
have **Sync all other types** turned on in Settings → Sync, so the
ones an agent writes reach only those devices (see `SYNC_FILE_TYPES` under
[Configuration](#configuration)).

### Upload links

Set `UPLOAD_LINKS_ENABLED=true` in your `.env` to let an agent that can run
`curl` save a large image, PDF or text file without sending its bytes through
the conversation: `vault_get_upload_link` gives the agent a one-time link and a
`curl` command that sends the file to `/upload` at your `PUBLIC_URL`.

That route answers without your `MCP_AUTH_TOKEN`: the link's code is its only
credential, good for one write of that one file, started within 3 minutes (see
[SECURITY.md](../../SECURITY.md#upload-links)).

In claude.ai, first add your server's domain under Settings → Capabilities →
Allowed websites, or the agent's `curl` cannot reach it.

A proxy in front of the server must accept a body up to `MAX_FILE_BYTES` for an
image or PDF, and up to 5 MiB for a text file or a large MCP request:

- Cloudflare's proxy and Tunnel refuse a body over 100 MB on the Free and Pro
  plans
  ([Error 413](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/)).
- API Gateway refuses a request over 10 MB, or one that takes over 30 seconds.
- nginx refuses a body over 1 MB until you raise `client_max_body_size`.

When your proxy's limit is below `MAX_FILE_BYTES` and you can't raise it, set
`PROXY_MAX_BODY_BYTES` to that limit in bytes: links then take an image or PDF
up to that size, and the agent is told that size before it sends.

Obsidian Sync carries a saved file to your other devices only up to your plan's
limit ([5 MB on Standard, 200 MB on Plus](https://obsidian.md/sync)).

## Read-only mode

Set `READONLY_MODE=true` in your `.env` to hide every tool that edits,
creates, moves, or deletes notes or files. The memory folder is not auto-created.
Connected clients can read and search but never edit.

The server is also read-only in the one-way sync modes, `SYNC_MODE=pull-only`
and `mirror-remote` (see [Configuration](#configuration)), even with
`READONLY_MODE=false`. Nothing uploads in those modes, so Obsidian Sync could
overwrite an agent's edits and keep no copy of them.

**Want one agent to only read while others write?** Set up a second install of
the same vault, as [Run more than one vault](#run-more-than-one-vault)
describes, with its own volumes, the same `VAULT_NAME`, and
`READONLY_MODE=true` in its `.env`. If `init` asks what the install should do,
choose **Give this install its own name**. Connect that agent to the second
install only.

**Need finer control?** `DISABLED_TOOLS` hides exactly the tools you name,
comma-separated — e.g. `DISABLED_TOOLS=vault_delete_note,vault_move_note`
keeps writes on but removes deleting and moving notes. Names match the Tool
column in the [README tools table](https://github.com/aliasunder/vault-cortex#tools).
It only ever takes tools away: it can't bring back one that read-only mode
or another setting has already hidden.

## Keep folders off the server

List the folders the agent must not see, separated by commas:
`SYNC_EXCLUDED_FOLDERS=Journal,Work/Clients`. The server never downloads them,
and your other devices keep syncing them. Spell each one exactly as in Obsidian,
with no slash at the start or end, because a misspelled folder is downloaded
without a warning.

- **Set it before the first start,** because a folder already on the server
  stays there until you delete all volumes and start again (see [Stop](#stop)).
  The CLI's `init` doesn't ask for it, so answer no to **Start the server
  now?**, edit `.env`, then run `npx vault-cortex@latest start`.
- **To show the agent only one folder,** keep it in a vault of its own, because
  every folder you don't list syncs, new ones included. A second synced vault
  needs [Sync Plus](https://obsidian.md/help/sync/plans).
- **Links:** a move or rename doesn't update links in the folders you list.
- **Notes the agent puts there:** a new note never reaches your other devices,
  and a moved one disappears from them. Restore the moved note in Obsidian under
  Settings → Sync → **Deleted files**.

## Deleting notes and files

A delete skips the vault's trash, and it syncs to your other devices like a
delete made in Obsidian. There are two ways to get a deleted note or file back:

- **Ask your agent**, while version history is on, to put back a note or text
  file it deleted ([Version history](#version-history)).
- **Use Obsidian Sync's version history** (Settings → Sync → Deleted files) for
  anything Sync uploaded. It keeps a deleted note for 1 month on Sync Standard
  and 12 months on Sync Plus, and a deleted attachment for two weeks on either
  plan.

A file you remove from the vault volume by hand while the container is stopped
comes back from Obsidian Sync. To keep it deleted, delete it in Obsidian, or
through your AI agent unless the server is [read-only](#read-only-mode).

## Version history

Before your agent changes or deletes a note, the server keeps its text for 30
days. Ask the agent to list a note's versions, show you one, or put one back,
even with Obsidian closed. Putting a version back is itself a change, so you can
undo that too.

Canvases, Bases and other UTF-8 text files up to 5 MiB are kept the same way.
Images and PDFs are not, and neither is a change you make in Obsidian, which
Obsidian Sync's version history covers.

The versions are in `history.db` on the data volume (`mcp_data`), never in your
vault. Once they take 500 MiB, the oldest are deleted sooner. Change the time or
the size with `VERSION_HISTORY_RETENTION_DAYS` and `VERSION_HISTORY_MAX_BYTES`.

**Want it off?** Set `VERSION_HISTORY_ENABLED=false` in `.env` and apply it as
the **Changed `.env`?** note under [Restart](#restart) says. Versions already
kept are deleted when they expire.

**With it off,** Obsidian Sync's version history takes back an agent's change
to a note: in Obsidian's File explorer, right-click the note (on a phone,
long-press it) and choose **Open version history**. Sync keeps a note's versions
for a month on the Standard plan and a year on Plus.
[Deleting notes and files](#deleting-notes-and-files) says how to get a deleted
note back.

**Removed something private from a note?** Its text stays in the versions until
they expire. You can delete every version now, and your search index and your
clients' sign-ins stay. Remove the version history files and restart the server:

```bash
docker exec vault-cortex sh -c "rm -f /data/history*.db*"
docker restart vault-cortex
```

If you gave the install its own name, use that name instead of `vault-cortex`.
With a single volume, replace `/data` with `/persist/data`, or with the `data`
folder under your own `STORAGE_ROOT`.

**On a one-click host, or with no shell?** Set
`VERSION_HISTORY_RETENTION_DAYS=1` instead, which works with version history
off too. Versions older than a day are deleted when the server restarts, and
the rest within two days. Remove the setting after that: while it stays, every
later version is kept for one day only.

## Daily notes

`vault_get_daily_note` uses the folder, date format and template set in
Obsidian's Daily notes options. Obsidian keeps them in
`.obsidian/daily-notes.json`, which reaches the server only when settings sync
is on at both ends:

- **Server side** — `SYNC_CONFIGS` defaults to
  `core-plugin-data,community-plugin-data,app`: the Daily notes and
  Templates options (Obsidian's **Core plugin settings**), community plugin
  settings such as the [Tasks plugin](https://publish.obsidian.md/tasks/)'s
  format (**Installed community plugins**), and the new-note location (**Main
  settings**); the
  [Configuration](#configuration) row lists the other categories.
- **Desktop side** — Obsidian Settings → Sync → **Vault configuration sync**,
  per device; Obsidian pushes only the categories you turn on there.

The server itself opens only four of the synced files (`daily-notes.json`,
`templates.json`, the Tasks plugin's settings and `app.json`), and no tool can
read `.obsidian/`, so a community plugin's API keys sit unread on the server. A
change in Obsidian applies on the next call once it syncs, with no restart.

Until `daily-notes.json` reaches the server, it uses `Daily Notes` and
`YYYY-MM-DD`. Until `templates.json` does, a note made from a
[template](../../README.md#templates) gets Obsidian's default date and time
formats, `YYYY-MM-DD` and `HH:mm`. When **New file location** is empty, the
server uses Obsidian's **Default location for new notes**, read once **Main
settings** has synced and the vault root until then. Daily notes kept there or
in the vault root are not protected by default
([Data Integrity](../../README.md#data-integrity) says why).

If the settings can't sync, or you use the
[Periodic Notes](https://community.obsidian.md/plugins/periodic-notes) plugin, whose
settings `daily-notes.json` doesn't hold, set `DAILY_NOTES_FOLDER` (`Journal`,
`Planner/Daily`, or `/` for the vault root), `DAILY_NOTES_FORMAT` (Obsidian's
date format tokens, such as `YYYY-MM-DD-dddd` or `YYYY/MM/DD`), or both in
`.env`; a set value wins over `daily-notes.json`.

The server writes dates as an English-language Obsidian does: month and weekday
names (`MMMM`, `MMM`, `dddd`, `ddd`) in English, and weeks that start on Sunday
(`ww`, `gggg`). If your Obsidian runs in another language and your daily note
format uses names or week numbers, the server looks for your daily notes under
the wrong names. Change the format in Obsidian to one made of the year, month and
day numbers, such as `YYYY-MM-DD`. If you set `DAILY_NOTES_FORMAT`, change it to
match.

## Configuration

Only `MCP_AUTH_TOKEN`, `PUBLIC_URL`, and `VAULT_NAME` are required, and Render
and Railway fill in `PUBLIC_URL` themselves. The `/setup` page supplies
`OBSIDIAN_AUTH_TOKEN` when it is left blank.
The table lists every optional setting, and [`.env.example`](./.env.example)
documents each one except `STORAGE_ROOT`. Apply `.env` edits as the
**Changed `.env`?** note under [Restart](#restart) says.

| Setting                          | Default                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                           | `8000`                                                      | Host port the CLI and Compose publish the server on. The `docker run` commands keep it at `8000` (see [Run more than one vault](#run-more-than-one-vault))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BIND_ADDRESS`                   | every address                                               | The address on this server that the server's port (`PORT`, 8000 by default) is published on. Set `127.0.0.1` once a tunnel or reverse proxy on this server fronts it (see **Close port 8000** under [Hardening](#hardening-recommended)). The CLI and Compose read it; the `docker run` commands ignore it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `INSTANCE_NAME`                  | `vault-cortex`                                              | Names this install's container, Compose project and volumes. Set it before the first start to run another vault on the same server (see [Run more than one vault](#run-more-than-one-vault)). **Valid values:** two or more lowercase letters, digits, hyphens or underscores, starting with a letter or digit. The CLI and Compose read it; the `docker run` commands set their own with `--name` and the volume names                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TZ`                             | `UTC`                                                       | Your IANA timezone (e.g. `America/New_York`) — affects daily note dates, timestamps, and the `{{date}}` and `{{time}}` of a note made from a [template](../../README.md#templates)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `OBSIDIAN_AUTH_TOKEN`            | —                                                           | Your Obsidian Sync token (Setup step 4). Left empty, the server uses the login saved on the volume. If no login is saved, or the server keeps failing to log in with the saved one, it starts on the `/setup` page so you can sign in. A set token that keeps failing to log in stops the container instead, because a `/setup` sign-in cannot replace it. The restart policy retries; when the log says Obsidian rejected the token, fix or clear the value and re-create the container. To sign in with a different account, set a new token and re-create the container; a set value always overrides the saved login                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `VAULT_PASSWORD`                 | —                                                           | Set this if your vault has end-to-end encryption enabled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MEMBER_SECRETS`                 | none                                                        | Consent-page secrets for other people who share the vault, as `name:secret` entries separated by commas; each person types their own secret on the consent page (see [Sharing a vault with several people](#sharing-a-vault-with-several-people)). The server refuses to start on a repeated name or secret, a secret equal to `MCP_AUTH_TOKEN`, a secret shorter than 32 characters, or an `MCP_AUTH_TOKEN` shorter than 32 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTHOR_PROPERTY`                | none                                                        | Property set to a person's name when they create a note while signed in with their member secret and leave the property out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `CIMD_ENABLED`                   | `true`                                                      | Lets an MCP client sign in with the details its maker publishes at an `https` address (a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)) instead of registering. Clients already signed in stay connected whether this is `true` or `false`. Set `false` when a sign-in keeps ending on a page that says the app's details couldn't be loaded, so that new sign-ins register the client instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `DASHBOARD_PASSWORD`             | none                                                        | Opens the [dashboard](#vault-cortex-dashboard) in place of `MCP_AUTH_TOKEN` (see [A password for the dashboard](#a-password-for-the-dashboard)). **Valid values:** 32 or more letters and digits, and not `MCP_AUTH_TOKEN` or a member's secret. The server refuses to start with a shorter value, one with a space, or one of those                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SIGN_INS_PAGE_ENABLED`          | `true`                                                      | Serves the [dashboard](#vault-cortex-dashboard)'s page that lists the signed-in apps and signs them out. Set `false` to turn it off, and the dashboard with it (see [Signed-in apps](#signed-in-apps))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `EMBEDDING_ENABLED`              | `true`                                                      | Set `false` for keyword-only search: no model download (~59MB), no vector index, and less memory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `EMBEDDING_MODEL`                | `Xenova/bge-small-en-v1.5`                                  | The embedding model semantic search runs, as a Hugging Face id (`owner/name`, or `owner/name@commit` for one version). The default is trained on English (see [Search in another language](#search-in-another-language)). Changing it embeds the whole vault again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `EMBEDDING_DIMENSIONS`           | `384`                                                       | How many dimensions the model's vectors have, from the model's page. With a wrong number, search falls back to keywords. Changing it embeds the whole vault again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `EMBEDDING_QUERY_PREFIX`         | none                                                        | The words the model expects before a search, such as `query:`. The server adds the space after them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `EMBEDDING_PASSAGE_PREFIX`       | none                                                        | The words the model expects before the text of a note, such as `passage:`. The server adds the space after them. Changing it embeds the whole vault again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `RERANK_MODE`                    | `blended`                                                   | `blended` reranks results with the cross-encoder, adding about 0.2 to 2 seconds per search on a two-core server; `none` skips reranking, for lower latency or for a vault in another language, because the default reranker is trained on English. Only takes effect when `EMBEDDING_ENABLED` is true                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `RERANKER_MODEL`                 | `Xenova/ms-marco-MiniLM-L-6-v2`                             | The cross-encoder that reranks results, as a Hugging Face id (`owner/name`, or `owner/name@commit` for one version). The default is trained on English (see [Rerank in another language](#rerank-in-another-language)). Only takes effect when `RERANK_MODE` is `blended`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `RERANKER_DTYPE`                 | `q8`                                                        | The precision of the reranker's weights, which picks the file in the model's `onnx/` folder: `q8` is `model_quantized.onnx`, `fp32` is `model.onnx`, and the others are `model_<value>.onnx`. Use `fp32` when the model has no `model_quantized.onnx`. **Valid values:** `fp32`, `fp16`, `q8`, `int8`, `uint8`, `q4`, `bnb4`, `q4f16`. An invalid value stops the server at startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `MEMORY_ENABLED`                 | `true`                                                      | Set `false` to hide the memory tools and skip creating the memory folder. `MEMORY_DIR` still supplies the defaults for `PROTECTED_PATHS` and `ORPHAN_EXCLUDE_FOLDERS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MEMORY_DIR`                     | `About Me`                                                  | Vault folder for structured memory files. A memory folder missing at startup is created with starter templates, so rename the existing folder in Obsidian before you change this                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `FILE_TOOLS_ENABLED`             | `true`                                                      | Set `false` to hide the file tools and leave file content out of search; `DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` hides only writing, deleting and moving                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `UPLOAD_LINKS_ENABLED`           | `false`                                                     | Set `true` to add `vault_get_upload_link` and `/upload`, one-time links that save a file without sending it through the conversation (see [Upload links](#upload-links)). Needs the file tools and `vault_write_file`; read-only mode hides it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `READONLY_MODE`                  | `false`                                                     | Set `true` to hide every tool that changes the vault and skip memory folder auto-creation — read and search only. Always on when `SYNC_MODE` is `pull-only` or `mirror-remote`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `DISABLED_TOOLS`                 | none hidden                                                 | Hide individual tools by name, comma-separated; names match the [README tools table](https://github.com/aliasunder/vault-cortex#tools). It cannot re-enable a tool another setting hides, and an unknown name stops the server at startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PROTECTED_PATHS`                | `MEMORY_DIR`, daily notes folder                            | Comma-separated folders whose notes and files can't be deleted or moved, and that no note or file can be moved into; their notes stay editable. The daily notes folder is read from `DAILY_NOTES_FOLDER` or `daily-notes.json` (see [Daily notes](#daily-notes) for root and empty settings). A value you set replaces both default folders, so list them too to keep them protected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ORPHAN_EXCLUDE_FOLDERS`         | daily notes folder, `Templates`, `MEMORY_DIR`               | Comma-separated folders whose notes orphan results (`vault_find_orphans`) leave out by default; a call can pass its own list. A list you set replaces all defaults; `ORPHAN_EXCLUDE_FOLDERS=,` excludes nothing, and an empty value uses the defaults                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `DAILY_NOTES_FOLDER`             | from `daily-notes.json`                                     | Sets the daily notes folder (see [Daily notes](#daily-notes)); `Daily Notes` when `daily-notes.json` hasn't reached the server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `DAILY_NOTES_FORMAT`             | from `daily-notes.json`                                     | Sets the daily note filename format, with the same tokens as Obsidian's date format setting (see [Daily notes](#daily-notes)); `YYYY-MM-DD` when `daily-notes.json` hasn't reached the server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SYNC_CONFIGS`                   | `core-plugin-data,community-plugin-data,app`                | Obsidian settings categories synced to the server, comma-separated (see [Daily notes](#daily-notes)). **Valid values:** `app`, `appearance`, `appearance-data`, `hotkey`, `core-plugin`, `core-plugin-data`, `community-plugin`, `community-plugin-data`; `none` syncs none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SYNC_MODE`                      | `bidirectional`                                             | Sync direction: `bidirectional`, `pull-only` (the server receives changes and never uploads any), or `mirror-remote` (the same, and Obsidian Sync also undoes any change made to the server's copy by hand). In both one-way modes, every tool that changes the vault is hidden, whatever `READONLY_MODE` says. An invalid value stops the container at boot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `CONFLICT_STRATEGY`              | `merge`                                                     | Obsidian Sync conflict resolution: `merge` integrates changes automatically; `conflict` writes a separate conflict file. In two-way sync, a device holding an older copy of a note can still replace what the server just wrote. To get the server's version back, in Obsidian's File explorer, right-click the note (on a phone, long-press it) and choose **Open version history**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SYNC_EXCLUDED_FOLDERS`          | _(empty)_                                                   | Folders to leave out of sync, comma-separated — the same list as Obsidian's Sync → Excluded folders (see [Keep folders off the server](#keep-folders-off-the-server)). Empty excludes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SYNC_FILE_TYPES`                | _(empty)_                                                   | Attachment types to sync, comma-separated — the same toggles as Obsidian's Sync → Selective sync. **Valid values:** `image`, `audio`, `video`, `pdf`, `unsupported`. **Empty (default):** `image,audio,video,pdf,unsupported`; a set value replaces the whole list. `unsupported` is Obsidian Sync's **Sync all other types**: the CSV, JSON, TXT, HTML, script and other UTF-8 files Vault Cortex reads and writes, plus archives and office files it stores but can't read; SVG syncs as `image`, and notes, canvases, and bases always sync. While this list includes `unsupported`, the server uploads these files in two-way sync, the ones an agent writes included. Other devices send and receive them only with **Sync all other types** turned on in their own Sync settings, so turn it on for every device that holds or should receive them. To stop syncing them, set `image,audio,video,pdf`; the copies already on the server stay. A value with an invalid entry is skipped whole, with a warning in the logs, and only `image,audio,video,pdf` sync |
| `DEVICE_NAME`                    | `vault-cortex`                                              | The device name that labels this container's changes in Obsidian's sync log                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PUID`, `PGID`                   | `1000`                                                      | User and group IDs the server and Obsidian Sync run as; at startup the container makes them the owner of the vault, search index and config folders                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `VERSION_HISTORY_ENABLED`        | `true`                                                      | Keeps the text a note had before an agent changes or deletes it, so the agent can put it back (see [Version history](#version-history)). Set `false` to hide the version tools and keep no new versions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `VERSION_HISTORY_RETENTION_DAYS` | `30`                                                        | Days a version is kept. **Valid values:** whole numbers of at least 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `VERSION_HISTORY_MAX_BYTES`      | `524288000` (500 MiB)                                       | The most disk space the versions take, in bytes; past it, the oldest go first. **Valid values:** whole numbers of at least `1048576` (1 MiB)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `WINDOWS_MODE`                   | `false`                                                     | Set `true` only when the vault is a folder on a Windows drive mounted into the container; the Docker volumes this guide sets up don't need it. With `true`, the file watcher switches to polling, and creating or moving a file stops using hard links                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAX_FILE_BYTES`                 | `52428800` (50 MiB)                                         | Largest file `vault_read_file` reads, in bytes; a larger file is refused, and a larger PDF is found in search by its name only. An upload link takes an image or PDF up to this, or up to `PROXY_MAX_BODY_BYTES` when that is set and lower, and a text file up to the lower of this and 5 MiB                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `MAX_IMAGE_OUTPUT_BYTES`         | `49152` (48 KiB)                                            | Byte budget for images `vault_read_file` returns, before base64 encoding; larger images are downscaled and recompressed to fit. Raise it for clients that accept larger responses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `MAX_PDF_RENDER_PAGES`           | `5`                                                         | At most this many PDF pages are rendered as images when `raw: true` is set on `vault_read_file`; `MAX_IMAGE_OUTPUT_BYTES` is divided across them, so fewer pages means higher quality each                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SERVICE_DOCUMENTATION_URL`      | the GitHub repo URL                                         | URL returned in OAuth discovery metadata                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `TRUST_PROXY_HOPS`               | `0`                                                         | Set `1` when exactly one proxy that adds the request's address to `X-Forwarded-For` (Caddy, Cloudflare Tunnel; nginx with `$proxy_add_x_forwarded_for`) fronts the server and nothing else can reach its port, so OAuth rate limiting and logs use the visitor's IP from `X-Forwarded-For` rather than the proxy's. With `0`, `X-Forwarded-For` is ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `TRUST_FORWARDED_HOPS`           | `0`                                                         | How many trailing `for=` entries in the [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header belong to proxies you control. `0` ignores the header; `1` when the proxy in front writes it (e.g. AWS API Gateway) and is the only way to reach the server; for a CDN in front of AWS API Gateway, see [`.env.example`](./.env.example)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PROXY_MAX_BODY_BYTES`           | none                                                        | Largest request body the proxy or tunnel in front of the server passes on, in bytes. Set it when that limit is below `MAX_FILE_BYTES` and can't be raised: upload links then take an image or PDF up to this size (see [Upload links](#upload-links)); a text file's link keeps its 5 MiB limit. `0` or a value that isn't a whole number stops the server at startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `LOG_LEVEL`                      | `info`                                                      | Logging verbosity: `debug`, `info`, `warn`, `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `LOG_DIR`                        | `/data/logs`; `$STORAGE_ROOT/data/logs` with `STORAGE_ROOT` | Directory for log files that survive container re-creation; `none` keeps only the container log (what `docker logs` shows), which Docker discards when the container is re-created. The single-volume `docker run` command under [Setup](#setup) passes its own `-e LOG_DIR`, which overrides `.env`, so change it in that command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `LOG_RETENTION_DAYS`             | `90`                                                        | Days to keep log files; cleanup runs at startup and each day. Digits only; `0` keeps today, and invalid values warn and use `90`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `LOG_MAX_DAILY_MB`               | `25`                                                        | Maximum MB per daily log file: whole numbers of at least 1, or `none` for no cap. At the cap, file logging pauses until midnight in `TZ`; the container log continues. On small disks, lower this or `LOG_RETENTION_DAYS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `STORAGE_ROOT`                   | —                                                           | One directory for everything that must persist, for hosting platforms that allow a single volume (see **Single persistent volume** under [Setup](#setup)). Must not contain `*`, `?`, or `[`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Hardening (recommended)

MCP requests require your token or an OAuth session; health checks and the
sign-in pages are public. These optional measures add defense-in-depth:

- **Close port 8000** — once a tunnel or reverse proxy on the same machine
  handles HTTPS, publish the port on that machine only, so no one can skip
  HTTPS or fake the client IP that `TRUST_PROXY_HOPS` and
  `TRUST_FORWARDED_HOPS` read.
  - With the CLI or Compose: set `BIND_ADDRESS=127.0.0.1` in the install's
    `.env`, then re-create the container with
    `npx vault-cortex@latest restart` or `docker compose up -d`.
  - With `docker run`: re-create the container with
    `-p 127.0.0.1:8000:8000` in place of `-p 8000:8000`, keeping your own
    host port if you changed it.
  - Proxy in its own container: inside a container, `127.0.0.1` is the
    container itself, so connect the proxy to the server's container over a
    shared Docker network.
  - Firewalls: ufw and firewalld on the machine don't close a port Docker
    publishes, because Docker routes around them. Your hosting provider's
    firewall (such as AWS security groups) does close it.

- **Keep browsers on HTTPS** — with a Cloudflare Tunnel or a reverse proxy, send
  the `Strict-Transport-Security` header (HSTS). After one visit, a browser
  refuses plain HTTP for that host name, on every port, until the header's
  `max-age` runs out, so skip this if another service on the same host name
  still needs plain HTTP.
  - Cloudflare Tunnel: turn on
    [HSTS](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/http-strict-transport-security/)
    for the domain. It covers every host name of that domain that Cloudflare
    proxies.
  - Caddy: add `header Strict-Transport-Security "max-age=31536000"` (a year, in
    seconds) to the server's site block.
  - nginx: add
    `add_header Strict-Transport-Security "max-age=31536000" always;` to the
    HTTPS `server` block.
  - To undo it sooner: send the header with `max-age=0` while HTTPS still works.

- **Restrict SSH access** — limit SSH to a VPN or trusted IPs instead of the
  open internet. [Tailscale](https://tailscale.com/) (free for personal use)
  creates a private network between your devices: install it on the VPS and
  your laptop, verify SSH works through the Tailscale hostname, then close
  port 22 in your firewall.

- **Give each device its own secret** — removing a lost device's secret then
  signs out only that device, and [Signed-in apps](#signed-in-apps) shows which
  device approved each app.

- **Add a second auth layer** — the reference [AWS deployment](../../DEPLOY.md)
  validates tokens once at the network edge (API Gateway + Lambda authorizer)
  and again at the server. The principle applies anywhere: an auth-aware
  proxy in front means a misconfigured server alone can't expose your vault.

These measures stack. Start with whichever is easiest for your setup — even
one makes a meaningful difference.

## Search in another language

Semantic search uses an embedding model trained on English. For a vault in
another language, you can set one trained on that language or on many:

1. Pick a model from Hugging Face's
   [Transformers.js list](https://huggingface.co/models?library=transformers.js&pipeline_tag=feature-extraction),
   which you can filter by language. It needs an `onnx/model_quantized.onnx`
   file, mean pooling and room for 512 tokens. A larger model needs more memory
   than the default one, which takes about 200 MB.
2. Set these in your `.env`, with the `EMBEDDING_*` values from the model's
   page, or from the original model's page when it links to one. Leave out a
   prefix the model doesn't use:

   ```bash
   EMBEDDING_MODEL=owner/name
   EMBEDDING_DIMENSIONS=384
   EMBEDDING_QUERY_PREFIX=query:
   EMBEDDING_PASSAGE_PREFIX=passage:
   RERANK_MODE=none
   ```

   If your `.env` already has a `RERANK_MODE` line, change that one. `none`
   turns off the default reranker, which is trained on English too. To use one
   that fits your language instead, see
   [Rerank in another language](#rerank-in-another-language).

   The server keeps the embedding model version it first downloads. To choose it,
   set `EMBEDDING_MODEL=owner/name@commit`, with the full commit hash from **Files
   and versions**, then **History**, on the model's page. Changing it later embeds
   the whole vault again.

3. Apply the edit as the **Changed `.env`?** note under [Restart](#restart)
   says. The server embeds the vault again in the background, and search finds
   a note by keyword only until its turn comes.
4. Check the [server logs](#verify): `embedding model loaded` names your model,
   and `embedding pass complete` follows once the notes are done. A line with
   `embedding model failed to load` or `embedding width mismatch` says what to
   fix.

In languages written without spaces between words, such as Japanese, Chinese
and Thai, keyword search finds only whole phrases and semantic search reads
only the start of a long note, whichever model you set.

## Rerank in another language

Once the [embedding model](#search-in-another-language) fits your language, a
reranker that does too moves the notes that answer a search closer to the top.
Prefer a small one: a multilingual reranker can take two to seven times as long
per search as the default, and 300 to 700 MB of memory. To use one:

1. Pick a cross-encoder from Hugging Face's
   [Transformers.js list](https://huggingface.co/models?library=transformers.js&pipeline_tag=text-ranking),
   which you can filter by language. It needs an `onnx/model_quantized.onnx` or
   `onnx/model.onnx` file, room for 512 tokens and a single output score (one
   `id2label` entry in its `config.json`).
2. Set it in your `.env`, with `RERANK_MODE` back at `blended` if you turned
   reranking off:

   ```bash
   RERANK_MODE=blended
   RERANKER_MODEL=owner/name
   ```

   If the model has no `onnx/model_quantized.onnx`, add `RERANKER_DTYPE=fp32`.

   To choose the model's version, set `RERANKER_MODEL=owner/name@commit`. Step 2
   of [Search in another language](#search-in-another-language) says where to
   find the commit. Changing the reranker or its version does not embed the
   vault again.

3. Apply the edit as the **Changed `.env`?** note under [Restart](#restart)
   says.
4. After the [server logs](#verify) show `embedding pass complete`, run a
   search, which loads the reranker. Results come without reranking until the
   logs show `reranker model loaded`. A `reranker` warning other than
   `is still loading` says what to fix.

With another reranker, `vault_memory_recall` can return more or fewer entries,
because its cutoff is fixed for the default one's scores. It scores up to 200
entries, so with a slow model it can take longer than your MCP client waits.

## Vault Cortex dashboard

Open `<PUBLIC_URL>/dashboard` in a browser on any device to see which apps are
signed in to your server, sign them out, and add a person or a device. Sign in
with your `MCP_AUTH_TOKEN`, or with a
[password of its own](#a-password-for-the-dashboard). With
[direct access](#direct-access-testing-only), it opens only on the server
itself.

Tick **Stay signed in on this browser** to stay signed in until 30 days pass
without a visit. Otherwise you are signed out after 30 minutes without use.
**Sign out** ends the sign-in of this browser or of every browser, and never an
app's.

### A password for the dashboard

Every program that holds your `MCP_AUTH_TOKEN` can open the dashboard with it.
To keep those programs out, set `DASHBOARD_PASSWORD` in your `.env` to 32 or
more random letters and digits, which a password manager or
`openssl rand -hex 32` makes, and apply the edit: see **Changed `.env`?** under
[Restart](#restart). Only that password then opens the dashboard, and your apps
keep working. A program that can read your `.env` still gets in.

## Signed-in apps

The [dashboard](#vault-cortex-dashboard)'s **Signed-in apps** page shows who
approved each app and when it last renewed its sign-in. An app in use does so
about every 6 hours.

- **To sign an app out,** tick it and press **Sign out selected**. It loses
  access at once, and the others stay connected. The connectors in claude.ai,
  Claude Desktop and Claude Mobile share one sign-in, so they sign out together.
- **Lost a device?** Follow the steps under **Lost a device?** on the page. A
  token, secret or password saved on the device works until you change it in
  your `.env` and apply the edit: see **Changed `.env`?** under
  [Restart](#restart).
- **To tell your own devices apart,** give each an entry in `MEMBER_SECRETS`,
  such as `alex-laptop`, and sign in on that device with its secret. The list
  then shows that name, and removing the entry signs out only that device.
  [Sharing a vault with several people](#sharing-a-vault-with-several-people)
  has the steps.
- **Not on the list:** an app that sends `MCP_AUTH_TOKEN` as a bearer token.
  Only changing the token stops it.
- **To turn the page off,** set `SIGN_INS_PAGE_ENABLED=false` in your `.env` and
  apply the edit. The dashboard has no other page, so that turns it off too.
  Turn it on again if you lose a device, because nothing else lists the
  signed-in apps or signs one out.

## Sharing a vault with several people

Give each person their own secret for the consent page, so removing one person
signs out only them. Keep `MCP_AUTH_TOKEN` for yourself, because whoever has it
can approve apps even after you remove their entry. It also opens the
[dashboard](#vault-cortex-dashboard), where everyone can be signed out, unless
you set [a password](#a-password-for-the-dashboard) for the dashboard.

**Set up with the CLI?** Run these from the folder you ran `init` in:

- `npx vault-cortex@latest member add alex` makes alex's secret and shows what to
  send.
- `npx vault-cortex@latest member get-secret alex` shows it again.
- `npx vault-cortex@latest member remove alex` signs alex out.

Adding or removing a person restarts a running server; see
[`member`](../../cli/#member).

**Set up with Docker Compose or `docker run`?**

1. On the [Signed-in apps](#signed-in-apps) page, type a name under **Add a
   person or device** and press **Create secret**. With the page off, make a
   secret the way you made `MCP_AUTH_TOKEN`.
2. List everyone's entry on one line in your `.env`:
   `MEMBER_SECRETS=alex:<secret>,sam:<secret>`.
3. Apply the edit: see **Changed `.env`?** under [Restart](#restart).

To remove a person without the CLI, delete their entry and apply the edit the
same way. Signing their apps out on the [Signed-in apps](#signed-in-apps) page
isn't enough, because their secret still works.

Send each person their secret and `<PUBLIC_URL>/mcp` by copy and paste. The
address must be an [`https` address](#https-access) for them to sign in. They
connect as [Connect your MCP client](#connect-your-mcp-client) says and paste
the secret on the consent page.

What the names do and don't do:

- Every person has full access to the vault.
- Each person connects from their own AI account. Two people on one account
  share one sign-in under the name of whoever approved it last, so removing the
  other person leaves it signed in.
- With `AUTHOR_PROPERTY=author`, a note a person's agent creates records the
  name of the entry they signed in with. To get a name on your own notes too,
  give yourself an entry and sign your own clients in again with its secret.

## Troubleshooting

**The `/setup` page shows an error after signing in.** After a wrong email,
password or two-factor code, try again on the same page. If the page names
`VAULT_NAME` or `VAULT_PASSWORD`, fix that value in `.env`, re-create the
container (see **Changed `.env`?** under [Restart](#restart)), then sign in on
the page again.

**"could not log in to Obsidian" in `docker logs`, and the container stops.** If
the lines above it show an "HTTP Error 5xx" or a network error, Obsidian couldn't
be reached, and the container retries on its own. Otherwise Obsidian rejected
your `OBSIDIAN_AUTH_TOKEN`: get a new one as step 4 of **Manual setup** under
[Setup](#setup) shows, check that it is in `.env`, and re-create the container (see
**Changed `.env`?** under [Restart](#restart)).

**"ob sync-setup failed" in `docker logs`, and the container stops.** In `.env`,
check that `VAULT_NAME` matches the vault's name in Obsidian exactly (it is
case-sensitive) and, for a vault with end-to-end encryption, that
`VAULT_PASSWORD` is its encryption password. Then re-create the container (see
**Changed `.env`?** under [Restart](#restart)).

**"VAULT_NAME is not set" in `docker logs`, and the container stops.** The
container needs your vault name to know which vault to sync. This guide's
`docker-compose.yml` refuses to start without it, but `docker run` and
hosting-platform settings pages don't check. Add
`VAULT_NAME=<your exact Obsidian vault name, case-sensitive>` to `.env` (or
pass `-e VAULT_NAME=...`) and re-create the container, because `docker start`
keeps the old settings. The **Changed `.env`?** note under [Restart](#restart)
gives the command for each setup method.

**"The vault is empty but this device has previously synced" in
`docker logs`, and the container stops.** The vault volume holds no files, and
two-way sync could delete your notes from your other devices. The container
stopped before anything was deleted from Obsidian Sync.

- **The vault is on another volume:** mount the volume this install last
  synced into, then re-create the container.
- **The vault is gone:**
  1. Delete the Sync setup with the command for your volumes:
     - Three volumes: `docker rm -f vault-cortex && docker volume rm vault-cortex_obsidian_config`
     - Single volume: the single-volume command under [Stop](#stop)
  2. Start the container again as under [Stop](#stop). If you signed in on the
     `/setup` page, [sign in there again](#sign-in-to-obsidian-sync). The server
     then downloads the vault from Obsidian Sync.

**"First sync failed with N file(s) still waiting to download" in
`docker logs`, and the container stops.** The container stopped on purpose.
Some files in your Obsidian Sync vault haven't downloaded to the server yet,
and starting two-way sync without them would delete them from your other
devices. This usually happens when many files need to download at once, such
as right after you change `SYNC_FILE_TYPES` or `SYNC_EXCLUDED_FOLDERS`, after
a restore that left files out, or after an update adds a type to the
`SYNC_FILE_TYPES` default.

1. Wait for the restart policy to retry, or run `docker start vault-cortex`.
   If the failure was a dropped connection, the next start picks up where
   this one stopped.
2. If it stops again with the same message, set `SYNC_MODE=pull-only` in
   `.env` and re-create the container, because `docker start` keeps the old
   settings. The **Changed `.env`?** note under [Restart](#restart) gives the
   command for each setup method. The server starts and keeps retrying the
   downloads, and `pull-only` never deletes anything from Obsidian Sync.
   The server is [read-only](#read-only-mode) until you switch back.
3. Later, set `SYNC_MODE=bidirectional` and re-create the container again.
   If it stops with this message again, the downloads haven't finished yet,
   so switch back to `pull-only` and try again later.

If it still stops after several hours, one file is probably failing to
download every time. In `docker logs`, the `Downloading` line just before
`Sync error:` names it. Then do one of these:

- Fix the file in Obsidian on another device.
- Delete it in Obsidian on another device. The deletion reaches every
  device. Obsidian Sync's version history (Settings → Sync → Deleted files)
  keeps a deleted note for 1 month on Sync Standard and 12 months on Sync
  Plus, and a deleted attachment for two weeks on either plan.
- Add its folder to `SYNC_EXCLUDED_FOLDERS`. That keeps every file in the
  folder off the server, not just the failing one.
- If it is a CSV, script, archive, office file or another file under
  **Sync all other types**, set `SYNC_FILE_TYPES=image,audio,video,pdf`. The
  server then stops downloading any such file and stops uploading the ones an
  agent writes.

N can be higher than the number of files you expect. It includes files that
your `SYNC_FILE_TYPES`, `SYNC_EXCLUDED_FOLDERS`, or `SYNC_CONFIGS` settings
leave out, and a sync that completes skips those.

**`ob sync-config --mode '…' failed` or `"SYNC_MODE" should be one of …` in
`docker logs`.** `SYNC_MODE` isn't one of `bidirectional`, `pull-only`, or
`mirror-remote`, so the server can't start. Before your first Obsidian
sign-in, you see the second message, and the `/setup` page doesn't load. Fix
the value in `.env` (or `-e SYNC_MODE=...`) and re-create the container, because
`docker start` keeps the old settings. The **Changed `.env`?** note under
[Restart](#restart) gives the command for each setup method.

**"This install is set up to sync a different vault than VAULT_NAME" in
`docker logs`, and the container stops.** The container's volumes hold the
Obsidian Sync setup for another vault, and starting would merge the two.
[Another vault's Sync setup](#another-vaults-sync-setup) gives the fixes.

**"container name vault-cortex already in use" from `docker compose up` or
`docker run`.** A container from another setup method, such as the CLI, holds
the name. Remove it with `docker rm -f vault-cortex` (your data stays in its
volumes), then run your command again. Setting up a second vault? Give it its
own name instead — see [Run more than one vault](#run-more-than-one-vault).

**"This sign-in can't continue", and the page ends with "invalid_target: The
resource parameter is not this server".** Your MCP client is connecting through
an address other than `PUBLIC_URL`, so the server refuses to issue it a token
for that address. Set `PUBLIC_URL` to the `https` address clients use (the tunnel,
gateway or proxy URL), re-create the container, and connect again. The
**Changed `.env`?** note under [Restart](#restart) gives the command for each
setup method. With [direct access](#direct-access-testing-only), send your
`MCP_AUTH_TOKEN` in a header instead of signing in.

**"This sign-in can't continue", and the page says the server doesn't have the
app's registration.** Your MCP client saved login details the server no longer
has. That happens when the server's volumes were deleted, or when a sign-in was
started more than an hour ago and never approved. Clear the client's stored
authorization for this server and reconnect so it registers fresh:

- **Claude Code:** `claude mcp remove vault-cortex`, then run both Claude Code
  commands under [Connect your MCP client](#connect-your-mcp-client) again.
- **Claude Desktop, Claude Mobile and claude.ai:** remove the connector under
  Settings → Connectors, then add it again.
- **mcp-remote without a `--header`:** delete the `.mcp-auth` folder in your
  home folder (`%USERPROFILE%\.mcp-auth` on Windows) and restart the client.
- **Other clients:** remove and re-add the server.

**"This sign-in can't continue", and the page says the server couldn't load the
app's details.** The server downloads those details from the website of your
MCP client's maker. Try again in a minute. If it keeps failing, the server may
have no internet access, or that site may refuse your hosting provider's
addresses. Clients already signed in stay connected. To make new sign-ins
register the client instead:

1. Set `CIMD_ENABLED=false` in `.env` and re-create the container (see
   **Changed `.env`?** under [Restart](#restart)).
2. Remove the server from the client that can't sign in and add it again, with
   the steps in the entry above.

**"Invalid token or secret" on the consent page even with the correct one.** The
consent form removes every space and line break from what you paste before
checking it, so a token or secret that wrapped across lines in a terminal still
works. A missing or extra character is the usual cause, so copy it again:

- your own sign-in: `MCP_AUTH_TOKEN` from your `.env`, or run
  `npx vault-cortex@latest get-auth-token` if you set up with the CLI;
- a person or device with its own `MEMBER_SECRETS` entry: the part after the
  colon in that entry, or run `npx vault-cortex@latest member get-secret <name>`
  if you set up with the CLI.

A token or entry you changed in `.env` by hand works only after the container is
re-created: see **Changed `.env`?** under [Restart](#restart).

**"Too many requests, please try again later", or `too_many_requests`, while
signing in.** The server accepts five sign-in requests a minute from one address.
Wait a minute, then try again.

If one person's sign-ins keep blocking another's, the server is counting everyone
behind your tunnel, proxy or gateway as one address. Your option's section under
[HTTPS access](#https-access) says how to count them separately.

**Every edit is refused with "no space left on device" or "its earlier text
could not be kept".** The disk that holds the data volume is full, or the server
can't write to it. An edit is refused rather than made with no way back.

- **If the disk is full,** free space on it.
- **If the disk already has room,** the [server logs](#verify) name the reason.
  To edit without versions meanwhile, turn [version history](#version-history)
  off.

**Vault re-syncs from scratch (or the search index is empty) after switching
between the CLI, Compose, and `docker run`.** Nothing is lost — your data is
still in the old volumes. All three methods use the same named volumes for
the same `INSTANCE_NAME`, so data normally carries over — but only when the
names match exactly, and a mismatch produces **no error**. Docker silently
creates fresh, empty volumes and the container starts with a clean slate:
Obsidian Sync registers a new device and re-syncs the vault, and the search
index rebuilds.

Confirm with `docker volume ls`: unprefixed names (`vault_data`) alongside
prefixed ones (`vault-cortex_vault_data`) mean an earlier setup used different
volumes.

The same thing happens when switching from the single-volume setup
(`vault-cortex_storage`) to the CLI or Compose, which create the three-volume
layout: `vault-cortex_storage` listed alongside the three is the tell, and
the way back is the single-volume `docker run` command under
[Setup](#setup).

Two ways to recover from a three-volume mismatch:

- **Let the re-sync finish (simplest).** Your vault's source of truth is
  Obsidian Sync, so the fresh volumes repopulate on their own — wait for the
  sync and index rebuild to complete, then delete the old volumes
  (`docker volume rm vault_data mcp_data obsidian_config`), which also deletes
  the [earlier versions](#version-history) of your notes that the server kept.

- **Carry your existing data over** — keeps the built search index (no
  re-embedding), the earlier versions of your notes and the already-registered
  Sync device. Remove the container
  and the freshly created volumes, copy each old volume into its prefixed
  counterpart, then start the server again with your preferred method:

  ```bash
  docker rm -f vault-cortex
  docker volume rm vault-cortex_vault_data vault-cortex_mcp_data vault-cortex_obsidian_config

  docker run --rm -v vault_data:/from -v vault-cortex_vault_data:/to \
    --entrypoint sh ghcr.io/aliasunder/vault-cortex:remote -c "cp -a /from/. /to/"
  docker run --rm -v mcp_data:/from -v vault-cortex_mcp_data:/to \
    --entrypoint sh ghcr.io/aliasunder/vault-cortex:remote -c "cp -a /from/. /to/"
  docker run --rm -v obsidian_config:/from -v vault-cortex_obsidian_config:/to \
    --entrypoint sh ghcr.io/aliasunder/vault-cortex:remote -c "cp -a /from/. /to/"
  ```
