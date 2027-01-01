# Deployment (AWS — SST + Lightsail)

Full cloud deployment using SST v4 for infrastructure-as-code. Provisions a Lightsail VM, API Gateway with Lambda authorizer, and CI/CD via GitHub Actions.

For simpler setups, see [`deploy/local/`](./deploy/local/) (Docker on your machine), [`deploy/remote/`](./deploy/remote/) (VPS + [Obsidian Sync](https://obsidian.md/sync)), or the hosted one-click guides under [`deploy/render/`](./deploy/render/) and [`deploy/railway/`](./deploy/railway/).

**Contents** — [Prerequisites](#prerequisites) · [One-time setup](#one-time-setup) · [Deploy](#deploy) · [Verify](#verify) · [Monitoring](#monitoring) · [Commands](#command-reference) · [Updating](#updating-the-deployed-app) · [Teardown](#tearing-down) · [CI/CD](#cicd) · [Hardening](#hardening) · [Custom Domain](#custom-domain-optional) · [Troubleshooting](#troubleshooting)

---

SST manages the AWS infrastructure declared in `sst.config.ts`, with each developer's resources isolated under a stage. The stage name is based on your OS username (SST writes it to `.sst/stage` the first time one-time setup step 3 runs an SST command). Commands below omit `--stage` to use the default.

## Prerequisites

- AWS credentials configured (`aws configure` or `AWS_PROFILE`)
- Docker installed locally
- A GitHub PAT with `read:packages` + `write:packages` scopes — only for pushing images from your machine with `npm run deploy:dev` (GitHub Actions uses its built-in `GITHUB_TOKEN` instead, and a public GHCR package pulls anonymously)
- A dedicated deploy SSH keypair at `~/.ssh/vault-cortex`. If you don't have one: `ssh-keygen -t ed25519 -f ~/.ssh/vault-cortex -C vault-cortex-deploy -N ""`. SST uploads the public key to Lightsail. Both local dev and CI use the same key so deploys never trigger an instance replacement.
- An [Obsidian](https://obsidian.md) vault (the data this server exposes)
- An [Obsidian Sync](https://obsidian.md/sync) subscription (the remote deploy bundles a sync process that mirrors the vault between this VM and your Obsidian apps)

## One-time setup

**1. Install deps:**

```bash
npm install
```

On Linux (x64), run `ONNXRUNTIME_NODE_INSTALL=skip npm install` instead —
see the Linux note in [CONTRIBUTING.md](./CONTRIBUTING.md#quick-start).

**2. Create the deploy `.env` file** (secrets live outside the repo at `~/.config/vault-cortex/.env`):

```bash
mkdir -p ~/.config/vault-cortex
cp .env.example ~/.config/vault-cortex/.env
chmod 600 ~/.config/vault-cortex/.env
```

`npm run deploy` and the other `npm run` SST commands load this file into SST, and `lightsail:up` reads it directly, so a value like `CUSTOM_DOMAIN` or a pinned `PUBLIC_URL` reaches the Lambda authorizer and the instance identically.

**3. Generate MCP auth token, write it into `.env`, and set SST secret:**

```bash
MCP_AUTH_TOKEN=$(openssl rand -hex 32)

if [ "$(uname)" = "Darwin" ]; then
  sed -i '' "s/^MCP_AUTH_TOKEN=.*/MCP_AUTH_TOKEN=$MCP_AUTH_TOKEN/" ~/.config/vault-cortex/.env
else
  sed -i "s/^MCP_AUTH_TOKEN=.*/MCP_AUTH_TOKEN=$MCP_AUTH_TOKEN/" ~/.config/vault-cortex/.env
fi

npm run sst -- secret set McpAuthToken "$MCP_AUTH_TOKEN"
```

`McpAuthToken` is the only SST secret the base deployment needs. The deploy copies it to an encrypted parameter in SSM Parameter Store, where the Lambda authorizer reads it. (The optional [Port 8000 Hardening](#port-8000-hardening-optional) adds two more secrets.) Obsidian credentials (`OBSIDIAN_AUTH_TOKEN`, `VAULT_NAME`) flow to Docker containers via the `.env` file, not through SST.

Then open `~/.config/vault-cortex/.env` and fill in the remaining values:

| Variable              | Value                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`          | Leave empty — `lightsail:up` fills it in: your [custom domain](#custom-domain-optional) if configured, else the API Gateway URL. Set a value only to pin a hostname |
| `GHCR_USER`           | Your GitHub username                                                                                                                                                |
| `GHCR_TOKEN`          | Optional — only if your GHCR package is private (used to log the instance in for pulls)                                                                             |
| `VAULT_NAME`          | Your Obsidian vault name (exact, case-sensitive)                                                                                                                    |
| `VAULT_PASSWORD`      | Only if vault has E2E encryption                                                                                                                                    |
| `OBSIDIAN_AUTH_TOKEN` | Generate with the command below                                                                                                                                     |

```bash
npx vault-cortex@latest get-sync-token
```

Or run the Docker image directly:

```bash
docker run --rm -it --entrypoint get-sync-token ghcr.io/aliasunder/vault-cortex:remote
```

The [`.env.example`](./.env.example) file also includes optional configuration for the embedding pipeline, the reranker, the memory system, file tools, read-only mode, version history, daily notes, timezone, OAuth metadata, and how MCP clients sign in. All have sensible defaults — see the remote guide's [Configuration](./deploy/remote/README.md#configuration) table.

**4. Authenticate to GHCR** (once per machine — only needed for pushing images from your machine with `npm run deploy:dev`; skip it if you deploy exclusively through CI, which authenticates with its built-in `GITHUB_TOKEN`):

```bash
echo "<your-github-pat>" | docker login ghcr.io -u <your-github-username> --password-stdin
```

## Deploy

```bash
npm run deploy:dev
```

That runs, in order:

1. `npm run deploy` — provisions Lightsail VM, API Gateway, Lambda authorizer
2. `npm run docker:publish` — builds (targeting linux/amd64) + pushes to GHCR
3. `npm run lightsail:up` — ensures `/opt/vault-cortex` exists, waits for Docker (cloud-init), logs into GHCR on the instance, resolves `PUBLIC_URL` (explicit value, else `CUSTOM_DOMAIN`, else the gateway URL — the same rule the Lambda authorizer uses), SCPs `docker-compose.yml` + `.env` carrying that value, then `docker compose pull && up -d`

On startup, Compose runs one `vault-cortex` container (the `:remote` image). Inside it, s6-overlay runs the init chain (Obsidian login → vault setup → a catch-up sync) and then supervises two processes in order: the sync process (mirrors your vault) → the MCP server. Both drop to the same UID (1000, adjustable via PUID/PGID) so they share the `/vault` volume. See [ARCHITECTURE.md § Container Startup](./ARCHITECTURE.md#container-startup) for the full diagram.

The repo-root `docker-compose.yml` names its volumes explicitly (`vault-cortex_vault_data`, `vault-cortex_mcp_index_data`, `vault-cortex_obsidian_config`) and does not read `INSTANCE_NAME`, so this deployment's data stays on those volumes whatever `.env` sets.

## Verify

```bash
# Full chain via API Gateway (the health endpoint is public):
curl <apiUrl>/healthz

# Direct hit on the Lightsail VM (skips API Gateway).
# Skip if you've set MCP_PORT_CIDRS=none (port 8000 blocked on the firewall)
# or BIND_ADDRESS=127.0.0.1 (port 8000 published on loopback only).
curl http://<lightsailIp>:8000/healthz

# If using ORIGIN_URL (tunnel/proxy), verify it reaches the MCP server.
# Once the tunnel hostname admits only the gateway (Port 8000 Hardening,
# step 6), a bare request gets 403 from Cloudflare Access — send the
# service token, as in step 7.
curl <ORIGIN_URL>/healthz
```

`<apiUrl>` comes from the `npm run deploy` output (also in `.sst/outputs.json`). The Lightsail IP is deliberately **not** an SST output — outputs print on every deploy, and on a public repo that means public Actions logs. Fetch it from AWS instead:

```bash
aws lightsail get-static-ip --static-ip-name vault-cortex-ip-<stage> \
  --query staticIp.ipAddress --output text
```

## Monitoring

### SSH into the server

```bash
ssh -i ~/.ssh/vault-cortex ubuntu@<lightsailIp>
```

`<lightsailIp>` comes from `aws lightsail get-static-ip` (see [Verify](#verify) — it is deliberately not an SST output). Uses the dedicated deploy key (`~/.ssh/vault-cortex`). To also SSH with your personal key, add it post-provision: `ssh -i ~/.ssh/vault-cortex ubuntu@<IP> "cat >> ~/.ssh/authorized_keys" < ~/.ssh/id_ed25519.pub`.

### Tailing logs

The container writes to stdout/stderr, captured by Docker's `json-file` log driver (10MB per file, 3 rotated files — ~30MB retained). One stream carries both processes: MCP server lines are structured JSON; the init chain's lifecycle lines carry an `[obsidian-sync]` or `[vault-cortex]` prefix, while the continuous sync process's own output is plain (unprefixed) text.

```bash
# Follow the logs in real time
docker logs -f vault-cortex

# With timestamps
docker logs -f --timestamps vault-cortex

# Last 50 lines + follow
docker logs -f --tail 50 vault-cortex

# Sync activity only — everything that isn't a JSON log line comes from
# the sync side (init chain + ob sync output):
docker logs vault-cortex 2>&1 | grep -v '^{'
```

### Filtering with jq

MCP server logs are structured JSON with `timestamp`, `level`, `message`, `source` (file:line), plus contextual properties like `requestId`, `tool`, `clientIp`, and `httpRequestId` or `sessionId`.

```bash
# Errors only (watcher failures, unhandled exceptions — things that need fixing)
docker logs vault-cortex 2>&1 | jq -R 'fromjson? | select(.level == "error")'

# Trace one request across all layers, from a client on MCP 2026-07-28
docker logs vault-cortex 2>&1 | jq -R 'fromjson? | select(.httpRequestId == "<HTTP request ID>")'

# The same for a client on an earlier MCP version, whose lines carry a session ID
# instead (request IDs repeat across sessions, so filter on both)
docker logs vault-cortex 2>&1 | jq -R 'fromjson? | select(.sessionId == "<session ID>" and .requestId == 1)'

# All activity from a specific client IP
docker logs vault-cortex 2>&1 | jq -R 'fromjson? | select(.clientIp == "203.0.113.42")'

# All tool calls
docker logs vault-cortex 2>&1 | jq -R 'fromjson? | select(.message == "tool_call")'

# Refused tokens and passwords, on /mcp, the consent page and the dashboard (a token
# the Lambda authorizer refuses never reaches the container; its auth_failed
# lines are in CloudWatch, below)
docker logs vault-cortex 2>&1 | jq -R 'fromjson? | select(.message == "oauth_token_rejected" or .message == "oauth_consent_bad_token" or .message == "dashboard_bad_password")'
```

Note: `2>&1` is needed because error-level logs go to stderr — piping to jq requires combining both streams.

### Log levels

| Level   | Meaning                           | Examples                                               |
| ------- | --------------------------------- | ------------------------------------------------------ |
| `error` | Something is broken — investigate | File watcher failure, unhandled exception              |
| `warn`  | Unexpected but not broken         | Refused token, stale session ID, tool input error      |
| `info`  | Normal operations                 | Tool calls, reads, writes, searches, session lifecycle |
| `debug` | Verbose tracing (dev only)        | File watcher indexing individual files                 |

Set `LOG_LEVEL` in `.env` to control the threshold (default: `info`).

Files under `LOG_DIR` (`/data/logs` by default) pause until midnight in `TZ`
(UTC by default) when they reach `LOG_MAX_DAILY_MB` (25 MB by default); the container log continues. A `file_logging_stopped` warning
means a disk or folder-access failure disabled file logging. Free disk space
or fix folder access, then restart the container to resume file logging.

### CloudWatch logs

API Gateway and the Lambda authorizer log to CloudWatch, separately from the container. Both log groups keep 1 year (set in `sst.config.ts`; SST's default is 1 month). A year of these logs is about 100 MB, inside the CloudWatch free tier.

```bash
# Authorizer invocations (log group name is stage-specific; list to find it)
aws logs describe-log-groups --query 'logGroups[].[logGroupName,retentionInDays]' --output table
aws logs tail /aws/lambda/<authorizer-function> --since 24h
```

## Command reference

| Command                    | What it does                                                                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run sst -- <command>` | Runs any local SST command with `~/.config/vault-cortex/.env` loaded. A shell variable overrides the matching file value.                                                                      |
| `npm run deploy`           | `sst deploy` with `~/.config/vault-cortex/.env` loaded — creates/updates AWS infra. First run provisions everything; subsequent runs are incremental.                                          |
| `npm run docker:publish`   | Builds the vault-cortex `:remote` image (linux/amd64) and pushes to GHCR.                                                                                                                      |
| `npm run lightsail:up`     | Resolves `PUBLIC_URL` (explicit value, else `CUSTOM_DOMAIN`, else the gateway), bootstraps the VM (mkdir, Docker wait, GHCR login), SCPs config, pulls + restarts containers. Volumes persist. |
| `npm run deploy:dev`       | Full chain: `deploy` → `docker:publish` → `lightsail:up`.                                                                                                                                      |
| `npm run remove`           | **Destructive** — deletes Lightsail VM, API Gateway, Lambda. Frees the ~$12–24 USD/mo Lightsail cost. Refuses to run while the stage is protected; see [Tearing down](#tearing-down).          |

All commands are idempotent and safe to run repeatedly.

## Updating the deployed app

App-only update (no infra changes):

```bash
npm run docker:publish && npm run lightsail:up
```

Infra changes (anything in `sst.config.ts`): use `npm run deploy:dev` (full chain) or `npm run deploy` (infra only).

A release can hold an infra change too. Until you deploy it, a new address such as `/dashboard` answers `401`.

## Tearing down

`npm run remove` refuses to run while `app()` in `sst.config.ts` sets
`protect: true`, and fails while the VM keeps `protect: true` and
`retainOnDelete: true`. Set `protect: false` in `app()` first, then clear
the VM's two lines by following
[RECOVERY.md Option B](./RECOVERY.md#option-b--sst-replace-clean-provision)
steps 1–3 (take a snapshot, wait for it, clear the two lines and deploy), so
that deploy records all three changes. Then run:

```bash
npm run remove   # removes Lightsail, API Gateway, Lambda
```

Afterwards restore the three lines so the edit is never committed.

---

## CI/CD

GitHub Actions runs lint/test/build plus security scans (secret detection, image vulnerabilities) on every PR and push to main, and handles releases via manual dispatch. CI deploys land on the same Lightsail instance as your laptop deploys (the `SST_STAGE` repo secret pins the SST stage).

### Workflows

| Workflow                    | Trigger                                                                                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`                    | PR + push to main                                                                             | `prettier:check`, `lint`, `markdownlint`, `lint:shell`, `knip`, `test`, `build`, plus `cli-smoke`, which runs the built CLI on each supported Node version and checks it refuses older ones                                                                                                                                                                                                                                         |
| `arch_smoke.yml`            | PR + push to main                                                                             | Builds both images on native amd64 and arm64 runners (no QEMU), boots the local one, then runs the upgrade tests and the boot tests of both                                                                                                                                                                                                                                                                                         |
| `umm_review.yml`            | PR (same-repo PRs the repo owner opens) + owner comment `@umm review` on a PR                 | Automated PR review bot: posts a review of the PR diff                                                                                                                                                                                                                                                                                                                                                                              |
| `pr_title.yml`              | PR, including title edits                                                                     | Fails a PR title that doesn't start with a commit type, such as `feat:` or `fix(search):`. See [CONTRIBUTING.md](./CONTRIBUTING.md#pull-request-process).                                                                                                                                                                                                                                                                           |
| `gitleaks.yml`              | PR + push to main                                                                             | Secret detection across the repo and its git history                                                                                                                                                                                                                                                                                                                                                                                |
| `trivy.yml`                 | PR + push to main + weekly cron                                                               | Vulnerability scan of the Docker image — PRs scan an image built from the branch (`trivy-pr` gates merges on fixable CRITICAL/HIGH findings); pushes and the cron scan the published GHCR `:latest` and `:remote` images report-only, at every severity. Findings upload as SARIF to the Security tab.                                                                                                                              |
| `scorecard.yml`             | Push to main + weekly cron                                                                    | [OpenSSF Scorecard](https://github.com/ossf/scorecard) supply-chain posture analysis; results upload to the Security tab. Also re-runs when branch protection settings change.                                                                                                                                                                                                                                                      |
| `manual_release.yml`        | Actions UI (`workflow_dispatch`)                                                              | Runs `embedding_tests.yml` and `upgrade_tests.yml`, then bumps version, commits, tags, pushes → calls `deploy.yml` → runs three jobs side by side: `publish-registry.yml`, `dockerhub-description.yml`, and a release job that updates `CHANGELOG.md`, creates the GitHub Release with notes from `.github/scripts/generate-notes.sh`, and attaches the signed image digests (see [Release Signing](./SECURITY.md#release-signing)) |
| `deploy.yml`                | Reusable (`workflow_call`)                                                                    | OIDC AWS auth → `sst deploy` → Docker build/push to GHCR + Docker Hub → SSH to Lightsail → `docker compose pull && up -d` → `/healthz` gate → host health report (non-blocking warning annotations when the instance's apt is broken, a security-update backlog has built up, or a kernel update awaits a reboot; `test_deploy.yml` runs the same step)                                                                             |
| `force_deploy.yml`          | Actions UI (`workflow_dispatch`)                                                              | Redeploys the current release with fresh configuration — no new image build. Re-runs SST, rewrites `.env` from current secrets/vars, restarts compose. Use after rotating a secret or repo variable.                                                                                                                                                                                                                                |
| `test_deploy.yml`           | Actions UI (`workflow_dispatch`)                                                              | Deploys the selected branch to the instance for testing without cutting a release — builds an amd64-only `remote`-target image pushed as `:test` (never `:remote`, `:latest`, or version tags, so released users are unaffected) and points the instance at it via `VAULT_CORTEX_TAG=test`. Run Force Deploy afterwards to return to the released image.                                                                            |
| `publish-registry.yml`      | Reusable (`workflow_call`)                                                                    | Publishes `server.json` to the [official MCP Registry](https://registry.modelcontextprotocol.io/) via `mcp-publisher`, authenticating with GitHub OIDC. Runs after `deploy` (so the GHCR image referenced in `server.json` already exists).                                                                                                                                                                                         |
| `cli_release.yml`           | Actions UI (`workflow_dispatch`)                                                              | Publishes the `cli/` package to npm via Trusted Publishing — independent of server releases. See [CONTRIBUTING.md](./CONTRIBUTING.md#the-cli-package).                                                                                                                                                                                                                                                                              |
| `cli_pty_tests.yml`         | Actions UI (`workflow_dispatch`)                                                              | Runs the CLI interactive PTY integration tests via node-pty. Also runs as a pre-publish gate in `cli_release.yml`.                                                                                                                                                                                                                                                                                                                  |
| `embedding_tests.yml`       | Actions UI (`workflow_dispatch`) + PRs that change the embedding tests or `package-lock.json` | Runs `npm run test:embedding`: boots the server with the real embedding model and reranker and checks search ranks over a synthetic vault. Caches the downloaded models. Also runs as a gate in `manual_release.yml`, before the version bump.                                                                                                                                                                                      |
| `upgrade_tests.yml`         | Actions UI (`workflow_dispatch`) + reusable (`workflow_call`) + PRs that change this workflow | Runs `npm run test:upgrade` on amd64: builds the `:latest` and `:remote` images, then checks that the vault, search and an earlier sign-in survive an upgrade from the last release. Also runs as a gate in `manual_release.yml`, before the version bump.                                                                                                                                                                          |
| `ghcr-cleanup.yml`          | Weekly cron + Actions UI                                                                      | Deletes untagged GHCR image digests to reclaim storage. Manual runs default to dry-run mode. Deletes need the repository's **Admin** role under the package's [Manage Actions access](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#ensuring-workflow-access-to-your-package); **Write** fails with 404.                                                           |
| `dockerhub-description.yml` | Reusable (`workflow_call`)                                                                    | Syncs `DOCKERHUB.md` to the Docker Hub repository description via `peter-evans/dockerhub-description`. Called by `manual_release.yml` after `deploy` — keeps the Hub listing in sync on every release.                                                                                                                                                                                                                              |

> **MCP Registry publishing is automatic.** `manual_release.yml` calls `publish-registry.yml`, so the [official MCP Registry](https://registry.modelcontextprotocol.io/) entry tracks every release — no manual `mcp-publisher publish`. It authenticates with [GitHub OIDC](https://modelcontextprotocol.io/registry/github-actions) and needs **no secret** (unlike the AWS OIDC role below, which you must provision): the registry authorizes the `io.github.<owner>/*` namespace from the OIDC token's repo owner.
>
> A fork's publish job fails until the fork renames the server under its own `io.github.<your-user>/` namespace: `io.github.aliasunder/vault-cortex` is hardcoded in `server.json`'s `name` and the `Dockerfile`'s `io.modelcontextprotocol.server.name` label, and the bump step in `manual_release.yml` writes the `ghcr.io/aliasunder/vault-cortex` image path into `server.json`. The job has no off switch, but a failed publish does not stop the GitHub Release.

### GitHub OIDC setup (for forkers)

The deploy workflow uses [GitHub OIDC](https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services) to assume an AWS IAM role without long-lived credentials. If you're forking this project, you need to create your own OIDC provider and IAM role in your AWS account.

**1. Create the OIDC provider and IAM role.** The reference deployment manages these via Terraform (replace `YOUR_ORG/YOUR_FORK`):

```hcl
resource "aws_iam_openid_connect_provider" "github_actions" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]

  # GitHub Actions OIDC root CA thumbprints. AWS no longer requires these
  # since June 2023 but keeping them satisfies older provider versions and
  # IaC scanners that still check for them.
  thumbprint_list = [
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]
}

resource "aws_iam_role" "github_deploy" {
  name = "github-deploy-vault-cortex"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = aws_iam_openid_connect_provider.github_actions.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }
        StringLike   = { "token.actions.githubusercontent.com:sub" = "repo:YOUR_ORG/YOUR_FORK:*" }
      }
    }]
  })
}
```

<details>
<summary><strong>Console alternative</strong> (no Terraform)</summary>

**Create the OIDC identity provider** in IAM (one-time, per AWS account):

- Provider URL: `https://token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`

See [AWS docs: Creating an OIDC provider](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html).

**Create an IAM role** with this trust policy (replace the repo reference with your fork):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::YOUR_ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": "repo:YOUR_ORG/YOUR_FORK:*"
        }
      }
    }
  ]
}
```

</details>

**2. Attach permissions.** SST recommends `AdministratorAccess` for simplicity; for production, scope the policy down — see [SST's IAM credentials guide](https://sst.dev/docs/iam-credentials).

**3. Set the role ARN** as the `AWS_DEPLOY_ROLE_ARN` secret in your fork's GitHub Actions settings.

### SST stage

SST creates a stage on the first SST command in one-time setup — the default is your OS username, stored in `.sst/stage`. For CI, the `SST_STAGE` secret must match this value so CI deploys land on the same Lightsail instance and SST state as your laptop deploys.

To find your stage: `cat .sst/stage` (after one-time setup).

### CI/CD configuration

**Variables** (Settings → Secrets and variables → Actions → Variables tab). To apply a changed Variable without cutting a release, run [Force Deploy](#workflows).

| Variable                              | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GHCR_USER`                           | GitHub username. Used in image tags and instance `.env`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `DOCKERHUB_USERNAME`                  | Optional. Docker Hub username. When set, images are mirrored to Docker Hub alongside GHCR on release and README syncs automatically. Omit to skip entirely.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `EMBEDDING_ENABLED`                   | Optional. Set `false` to disable the embedding pipeline — skips model download, vector tables, embedding passes, and hybrid search. Search falls back to FTS5 keyword matching. Default: `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `EMBEDDING_MODEL`                     | Optional. The embedding model, as a Hugging Face id (`owner/name` or `owner/name@commit`), for a vault in a language other than English (see the remote guide's [Search in another language](./deploy/remote/README.md#search-in-another-language)). Default: `Xenova/bge-small-en-v1.5`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EMBEDDING_DIMENSIONS`                | Optional. How many dimensions the embedding model's vectors have. Default: `384`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `EMBEDDING_QUERY_PREFIX`              | Optional. The words the embedding model expects before a search. Default: none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `EMBEDDING_PASSAGE_PREFIX`            | Optional. The words the embedding model expects before the text of a note. Default: none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `RERANK_MODE`                         | Optional. `blended` (default) reranks results with the cross-encoder, adding about 0.2 to 2 seconds per search on a two-core server; `none` skips reranking, for lower latency or for a vault in another language, because the default reranker is trained on English. Only takes effect when `EMBEDDING_ENABLED` is true.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `RERANKER_MODEL`                      | Optional. The reranker that `RERANK_MODE=blended` runs, as a Hugging Face id (`owner/name` or `owner/name@commit`), for a vault in a language other than English (see the remote guide's [Rerank in another language](./deploy/remote/README.md#rerank-in-another-language)). Default: `Xenova/ms-marco-MiniLM-L-6-v2`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `RERANKER_DTYPE`                      | Optional. The precision of the reranker's weights; the remote guide's [Configuration](./deploy/remote/README.md#configuration) lists the values. Default: `q8`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `MEMORY_ENABLED`                      | Optional. Set `false` to disable the memory layer entirely — hides memory tools, skips bootstrap, omits memory from server metadata. Default: `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `FILE_TOOLS_ENABLED`                  | Optional. Set `false` to hide the file tools (`vault_read_file`, `vault_write_file`, `vault_delete_file`, `vault_move_file`, `vault_list_files`, `vault_get_upload_link`) and leave file content out of search; `DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` keeps file reads and removes only writing, deleting and moving. Default: `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `UPLOAD_LINKS_ENABLED`                | Optional. Set `true` to add `vault_get_upload_link` and `PUT /upload`, one-time links an agent with `curl` uses to save a file without sending it through the conversation (see the remote guide's [Upload links](./deploy/remote/README.md#upload-links)). Disabling `vault_write_file` also hides them. `PUT /upload` skips the Lambda authorizer, because the link's code is its credential. A link takes an image or PDF up to 10 MB (API Gateway's limit) and a text file up to 5 MiB, or `MAX_FILE_BYTES` when that is lower. An upload that takes over 30 seconds fails at the gateway. Default: `false`.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `READONLY_MODE`                       | Optional. Set `true` to hide every tool that changes the vault and skip memory folder auto-creation — read and search only. Default: `false`. Always on when `SYNC_MODE` is `pull-only` or `mirror-remote`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `DISABLED_TOOLS`                      | Optional. Hide individual tools by name, comma-separated. Names match the Tool column in the [README tools table](./README.md#tools). Subtractive only; an unknown tool name stops the server at startup. Default: none hidden.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `MEMORY_DIR`                          | Optional. Memory folder name in the vault (default: `About Me`). See the remote guide's [Configuration](./deploy/remote/README.md#configuration) table before changing it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PROTECTED_PATHS`                     | Optional. Comma-separated folders protected from deletion and moves (default: `MEMORY_DIR` plus the daily notes folder, read from `DAILY_NOTES_FOLDER` or `.obsidian/daily-notes.json`, default `Daily Notes`; none when that setting is the vault root or empty). Overrides the default entirely when set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ORPHAN_EXCLUDE_FOLDERS`              | Optional. Comma-separated folders excluded from orphan detection (default: the daily notes folder, `Templates`, and `MEMORY_DIR`). The `DAILY_NOTES_FOLDER` variable wins; otherwise synced `.obsidian/daily-notes.json` is reread per query (fallback `Daily Notes`). Overrides the default entirely when set. Use `,` to exclude nothing; an empty value uses the defaults. See the remote guide's [Daily notes](./deploy/remote/README.md#daily-notes) for root and empty settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SERVICE_DOCUMENTATION_URL`           | Optional. URL in OAuth discovery metadata (default: `https://github.com/aliasunder/vault-cortex`). Set to your fork's URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SYNC_CONFIGS`                        | Optional. Obsidian settings categories synced to the server, comma-separated (default: `core-plugin-data,community-plugin-data,app` — daily-notes and templates settings, the Tasks plugin's format, and the new-note location). Set `none` to disable. See the remote guide's [Daily notes](./deploy/remote/README.md#daily-notes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SYNC_EXCLUDED_FOLDERS`               | Optional. Folders to leave out of Obsidian Sync, comma-separated — the same list as Obsidian's Sync → Excluded folders. Unset syncs everything.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SYNC_FILE_TYPES`                     | Optional. Attachment types to sync, comma-separated. **Valid values:** `image`, `audio`, `video`, `pdf`, `unsupported`. **Unset (default):** `image,audio,video,pdf,unsupported`; a set value replaces the whole list. `unsupported` is Obsidian Sync's **Sync all other types**: the CSV, JSON, TXT, HTML, script and other UTF-8 files Vault Cortex reads and writes, plus archives and office files it stores but can't read; SVG syncs as `image`, and notes, canvases, and bases always sync. While this list includes `unsupported`, the server uploads these files in two-way sync, the ones an agent writes included. Other devices send and receive them only with **Sync all other types** turned on in their own Sync settings, so turn it on for every device that holds or should receive them. To stop syncing them, set `image,audio,video,pdf`; the copies already on the server stay. A value with an invalid entry is skipped whole, with a warning in the logs, and only `image,audio,video,pdf` sync. |
| `DAILY_NOTES_FOLDER`                  | Optional. Sets the daily notes folder: any vault-relative path, or `/` for the vault root (default: read from the vault's `.obsidian/daily-notes.json`; `Daily Notes` when that file is missing or unreadable). See the remote guide's [Daily notes](./deploy/remote/README.md#daily-notes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `DAILY_NOTES_FORMAT`                  | Optional. Sets the daily note filename format, in the same tokens as Obsidian's daily note date format setting (default: read from the vault's config, falling back to `YYYY-MM-DD`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TZ`                                  | Optional. Container timezone (default: `UTC`). Affects memory date stamps, `vault_get_daily_note` date resolution, and the `{{date}}` and `{{time}}` of a note made from a template. Set to your IANA timezone (e.g. `America/New_York`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `LOG_LEVEL`                           | Optional. Logging verbosity: `debug`, `info`, `warn`, `error`. Default: `info`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `LOG_DIR`                             | Optional. Directory for persistent log files inside the container. Default: `/data/logs`; `none` disables log files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `LOG_RETENTION_DAYS`                  | Optional. Days to keep log files; cleanup runs at startup and each day. Digits only; `0` keeps today. Invalid values warn and use `90`. Only applies when `LOG_DIR` is a path. Default: `90`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `LOG_MAX_DAILY_MB`                    | Optional. Maximum MB per daily log file; file logging resumes at midnight in `TZ` (UTC by default) after reaching the cap, while the container log continues. Whole numbers of at least 1, or `none` to disable the cap. Default: `25`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `WINDOWS_MODE`                        | Optional. Set `true` when the vault is on a Windows drive (Docker Desktop). Default: `false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PUID` / `PGID`                       | Optional. User and group IDs the container runs as (default: `1000`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DEVICE_NAME`                         | Optional. The name this server registers as in Obsidian Sync (default: `vault-cortex-lightsail`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CONFLICT_STRATEGY`                   | Optional. Obsidian Sync conflict strategy (default: `merge`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SYNC_MODE`                           | Optional. Obsidian Sync direction: `bidirectional` (default), `pull-only` or `mirror-remote`. In both one-way modes, every tool that changes the vault is hidden, whatever `READONLY_MODE` says. The remote guide's [Configuration](./deploy/remote/README.md#configuration) table says how the two differ. An invalid value stops the container at boot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MAX_FILE_BYTES`                      | Optional. Largest file `vault_read_file` reads, in bytes (default: `52428800`, 50 MiB). A larger PDF is found in search by name only. It also caps what an upload link takes (see `UPLOAD_LINKS_ENABLED`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAX_IMAGE_OUTPUT_BYTES`              | Optional. Byte budget for an image `vault_read_file` returns; larger images are shrunk to fit (default: `49152`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MAX_PDF_RENDER_PAGES`                | Optional. Pages `vault_read_file` renders as images for a PDF read with `raw: true` (default: `5`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `VERSION_HISTORY_ENABLED`             | Optional. Set `false` to hide the version tools and keep no new versions of notes (see the remote guide's [Version history](./deploy/remote/README.md#version-history)). Default: `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `VERSION_HISTORY_RETENTION_DAYS`      | Optional. Days an earlier version is kept. Whole numbers of at least 1. Default: `30`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `VERSION_HISTORY_MAX_BYTES`           | Optional. The most disk space the versions take, in bytes. Whole numbers of at least `1048576` (1 MiB). Default: `524288000` (500 MiB).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTHOR_PROPERTY`                     | Optional. Property `vault_write_note` sets to the name of the member whose MCP client creates a note, when the call leaves it out (see [Sharing a vault with several people](./deploy/remote/README.md#sharing-a-vault-with-several-people)). Default: none (no property is set).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CIMD_ENABLED`                        | Optional. Set `false` to make new sign-ins register the client instead of using the details its maker publishes at an `https` address (a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)), which the instance downloads at each new sign-in. Clients already signed in stay connected whether this is `true` or `false`. Default: `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SIGN_INS_PAGE_ENABLED`               | Optional. Set `false` to turn off the dashboard's page that lists the signed-in apps and signs them out, and the dashboard with it (see [Signed-in apps](./deploy/remote/README.md#signed-in-apps)). Default: `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TRUST_PROXY_HOPS`                    | Optional. Trusted reverse-proxy hops for deriving `req.ip` from `X-Forwarded-For` (the fallback client IP). The compose file defaults the instance to `0`, because without `ORIGIN_URL` the gateway reaches the instance through its public port, which stays open to everyone; set `1` for `ORIGIN_URL` deployments (a tunnel between the gateway and the instance).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TRUST_FORWARDED_HOPS`                | Optional. How many entries from the end of the [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header's `for=` list to count to reach the client IP (OAuth rate limiting, request logs); `0` ignores the header. The compose file defaults the instance to `0`, because the open port lets anyone write the header; set `1` once the tunnel admits only the gateway (API Gateway reports visitors there and sends no `X-Forwarded-For`). For `ORIGIN_URL` and CDN setups, see the **Client-IP trust with ORIGIN_URL** callout under [Port 8000 Hardening](#port-8000-hardening-optional).                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `TRUST_CDN_CLIENT_IP_HEADER`          | Optional, `true` or `false`. When `true`, the client IP (OAuth rate limiting, request logs) is the `CDN-Client-IP` request header whenever it holds exactly one IP address; otherwise the two settings above decide. Set it once the gateway requires the CDN's client certificate and the CDN writes the header: [Refuse clients that skip the CDN](#refuse-clients-that-skip-the-cdn-optional) gives the rule and the order. Default: `false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BIND_ADDRESS`                        | Optional. The instance address the container publishes port 8000 on. Set `127.0.0.1` once `ORIGIN_URL` routes through a tunnel or proxy on the instance (step 10 under [Port 8000 Hardening](#port-8000-hardening-optional)) to publish the port on loopback only. Remove it before clearing `ORIGIN_URL` (Rollback there). Default: unset (every IPv4 address).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED` | Optional, SST deploys only. Set `true` once the tunnel hostname behind `ORIGIN_URL` is locked with a Cloudflare Access service token — API Gateway then presents the `OriginAccessClientId` / `OriginAccessClientSecret` SST secrets on every request (see [Port 8000 Hardening](#port-8000-hardening-optional), steps 5–8). It has no effect unless `ORIGIN_URL` is set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `DISABLE_EXECUTE_API_ENDPOINT`        | Optional. Requires the `CUSTOM_DOMAIN` secret. Set `true` once every client uses the custom domain: the gateway stops answering on its default `execute-api` hostname at the next deploy. With a CDN in front of the custom domain, `TRUST_CDN_CLIENT_IP_HEADER` needs this and the `CUSTOM_DOMAIN_TRUSTSTORE_URI` secret first; see [Refuse clients that skip the CDN](#refuse-clients-that-skip-the-cdn-optional).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

**Secrets** (Settings → Secrets and variables → Actions → Secrets tab):

| Secret                         | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AWS_DEPLOY_ROLE_ARN`          | IAM role ARN from the [OIDC setup](#github-oidc-setup-for-forkers) above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AWS_REGION`                   | AWS region for SST deployment (default: `us-east-1`). Must match the region in `sst.config.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SST_STAGE`                    | SST stage name — see [SST stage](#sst-stage) above. Must match your local `.sst/stage` so CI and laptop deploys target the same infrastructure.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PUBLIC_URL`                   | Optional. The URL clients reach the server at. When unset, the deploy derives it: `https://<CUSTOM_DOMAIN>` if that secret is set, otherwise the gateway's own `https://<id>.execute-api.<region>.amazonaws.com`. Set it to pin a hostname, for example to keep the execute-api URL through a [custom-domain](#custom-domain-optional) cutover. Whatever the value, it is written into the instance `.env`, used for the healthcheck, and set on the Lambda authorizer, which rejects any access token whose issuer or audience was minted for a different URL. Changing it on a live deployment therefore invalidates every access token (403) — every connected client stays cut off until you reconnect it. |
| `VAULT_NAME`                   | Exact (case-sensitive) Obsidian vault name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GHCR_TOKEN`                   | Optional. Only needed when your GHCR package is private (a fork's first push defaults to private): a classic PAT with `read:packages`, used to log the instance in for pulls. Image pushes use the built-in `GITHUB_TOKEN`; when unset, the deploy clears any stored credential and the instance pulls anonymously.                                                                                                                                                                                                                                                                                                                                                                                            |
| `DOCKERHUB_TOKEN`              | Optional. Docker Hub access token with `Read & Write` repository permissions. Used by deploy (image push) and dockerhub-description (DOCKERHUB.md sync). Only needed when `DOCKERHUB_USERNAME` is set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MCP_AUTH_TOKEN`               | Same value as the `McpAuthToken` SST secret. Written into the instance `.env` for the Express auth layer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `MEMBER_SECRETS`               | Optional. Consent-page secrets for other people sharing the vault, as `name:secret` entries separated by commas. They approve OAuth sign-ins only, so the `McpAuthToken` SST secret and the Lambda authorizer stay as they are. If you also run `npm run lightsail:up`, make each change in `~/.config/vault-cortex/.env` too, because that command copies the file to the instance. Removing or changing an entry revokes that person's grants at the next deploy (see [Sharing a vault with several people](./deploy/remote/README.md#sharing-a-vault-with-several-people)).                                                                                                                                 |
| `DASHBOARD_PASSWORD`           | Optional. Password for the dashboard at `/dashboard`, in place of `MCP_AUTH_TOKEN` (see [A password for the dashboard](./deploy/remote/README.md#a-password-for-the-dashboard)). 32 or more letters and digits, and not `MCP_AUTH_TOKEN` or a member's secret; a shorter value, one with a space, or one of those stops the server at startup. If you also run `npm run lightsail:up`, make each change in `~/.config/vault-cortex/.env` too. Changing it signs every browser out of the dashboard. Unset: `MCP_AUTH_TOKEN` opens the dashboard.                                                                                                                                                               |
| `OBSIDIAN_AUTH_TOKEN`          | Output of `npx vault-cortex@latest get-sync-token` — see [One-time setup](#one-time-setup).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `VAULT_PASSWORD`               | Optional. Only set if your vault uses end-to-end encryption. Empty value is fine and ships through to `.env` as `VAULT_PASSWORD=`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SSH_PUBKEY`                   | Public key contents of your `~/.ssh/vault-cortex.pub` (literal, single line). Same key local dev and CI use — see [Prerequisites](#prerequisites).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SSH_PRIVATE_KEY`              | Private half (`~/.ssh/vault-cortex`, full multi-line block including BEGIN/END markers). Loaded by `webfactory/ssh-agent` for SCP/SSH to the instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ORIGIN_URL`                   | Optional. Routes API Gateway through a tunnel or proxy on the instance instead of its public port 8000; see [Port 8000 Hardening](#port-8000-hardening-optional). The deploy refuses a loopback `BIND_ADDRESS` Variable, such as `127.0.0.1`, while this is empty.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MCP_PORT_CIDRS`               | Optional. Who can reach port 8000 on the Lightsail firewall; `none` blocks direct access. See [MCP_PORT_CIDRS reference](#mcp_port_cidrs-reference).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `CUSTOM_DOMAIN`                | Optional. Custom domain for API Gateway (e.g. `mcp.example.com`) — see [Custom Domain](#custom-domain-optional). Set together with `CUSTOM_DOMAIN_CERT_ARN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `CUSTOM_DOMAIN_CERT_ARN`       | Optional. ARN of an **Issued** ACM certificate (same region as the API) covering `CUSTOM_DOMAIN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `CUSTOM_DOMAIN_TRUSTSTORE_URI` | Optional. Requires the `DISABLE_EXECUTE_API_ENDPOINT` Variable. S3 address of the truststore, a PEM file with the certificate authority that signed your CDN's client certificate. The custom domain then refuses every client without a certificate from that authority. Set it only after the CDN presents its certificate — see [Refuse clients that skip the CDN](#refuse-clients-that-skip-the-cdn-optional).                                                                                                                                                                                                                                                                                             |

`SSH_PUBKEY` and `SSH_PRIVATE_KEY` are the two halves of the dedicated deploy keypair set up in [Prerequisites](#prerequisites). Generating a new keypair just for CI would cause SST to replace the Lightsail VM on the next deploy — that's why local and CI share the same key.

### Cutting a release

Actions tab → "Manual Release" → Run workflow → choose `patch`/`minor`/`major`. The workflow runs the embedding and upgrade tests, then bumps the version in `package.json`, `package-lock.json`, and `server.json`, commits, tags, deploys, and creates the GitHub Release. Tick `skip_deploy` when restarting compose would overwrite a manually deployed stack: the Docker image is still built and pushed, but the SST deploy and the instance update are skipped.

When either gate fails, the release stops before its version commit and tag, so nothing needs undoing. The embedding job reports these failures:

| What the job log shows                                                                                                                                              | Cause                                                                                                                                                                                                              | What to do                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A hook timeout, `no "embedding pass complete" line`, `the embedding pass failed on`, `the server logged a warn` or `an error`, or `query warm-up logged problem(s)` | A failed Hugging Face download or a slow runner; when a re-run fails the same way, a broken model runtime, often from a dependency bump, or a model pin (`embedder.ts`, `reranker.ts`) that names a missing commit | Re-run the failed job. When it fails the same way, fix or revert the change in a PR, then dispatch the release again                                                                                                                                         |
| `rank N, max rank M, top results: …`, or any other failed assertion                                                                                                 | A search change, a dependency bump, or a changed model pin in `embedder.ts` or `reranker.ts`                                                                                                                       | A re-run fails the same way. Read each query's ranks with the search eval command that follows `npm run test:embedding` in [CONTRIBUTING.md → Quick Start](./CONTRIBUTING.md#quick-start), fix or revert the change in a PR, then dispatch the release again |

The upgrade job reports these failures:

| What the job log shows                                                                                                                    | Cause                                                                                                                                              | What to do                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `the vault is exactly as the last release left it` fails, with the paths and fields that differ                                           | The new build added, changed or removed a file or folder in the vault                                                                              | Fix or revert the change in a PR, then dispatch the release again                                                                                                                                                                                                             |
| `records every sample path after the last release` or `records the read-only note and the link as they were seeded` fails                 | The last release added, changed or removed a file or folder in the sample vault                                                                    | Correct the expected paths or values in `src/__tests__/upgrade/` in a PR, then dispatch the release again. When the last release should not have made that change, fix the server in the same PR and restore the expected paths or values after the release                   |
| A test named for a search, an access token, a refresh token or a version of a note fails, or an error names the container `upgrade-…-new` | A slow runner; when a re-run fails the same way, search, an earlier sign-in, version history or the start itself stopped working after the upgrade | Re-run the failed job. When it fails the same way, fix or revert the change in a PR, then dispatch the release again                                                                                                                                                          |
| `Last release … failed`, caused by `search by meaning never found` with `"searchMode":"fts"`                                              | The last release could not load its search models, which it downloads from huggingface.co                                                          | Re-run the failed job when huggingface.co answers. When it fails the same way, follow the next row                                                                                                                                                                            |
| `Last release … failed` with any other cause                                                                                              | A slow runner; when a re-run fails the same way, the last release cannot run the steps the test takes before the upgrade                           | Re-run the failed job. When it fails the same way, open a PR that makes `src/__tests__/upgrade/helpers/upgrade-global-setup.ts` start from the release before it (the workflows pass no `RELEASED_VERSION`), dispatch the release again, and revert that PR after the release |
| `Could not pull …`, and no test ran, or another failed `docker` command                                                                   | The registry or the runner's Docker did not answer                                                                                                 | Re-run the failed job                                                                                                                                                                                                                                                         |

Direct commits to `main` are blocked by a branch ruleset — every change lands via PR. Release automation is the only actor that pushes to `main` directly: `manual_release.yml` pushes the version-bump and CHANGELOG commits, and `cli_release.yml` pushes the CLI's version-bump commit.

### Rotating SSH keys

Changing the deploy keypair **triggers a VM replacement**. The `SSH_PUBKEY` GitHub secret flows through CI → `sst deploy` → `readSshPublicKey()` → Lightsail KeyPair `publicKey`. A changed public key replaces the KeyPair, which cascades to an Instance replacement. There's no way to rotate the SST-managed key without replacing the VM.

**Steps:**

1. Take a manual snapshot (rollback point if the replacement goes wrong) and unprotect the instance (required — `protect: true` blocks replacement): follow [RECOVERY.md Option B](./RECOVERY.md#option-b--sst-replace-clean-provision) steps 1–3
2. Regenerate the key: `ssh-keygen -t ed25519 -f ~/.ssh/vault-cortex -C vault-cortex-deploy -N ""`
3. Update both `SSH_PUBKEY` and `SSH_PRIVATE_KEY` GitHub secrets
4. Deploy — the VM is replaced with a fresh disk
5. Re-protect the new instance: RECOVERY.md Option B step 6

**Data implications:** vault re-syncs from Obsidian and the search index rebuilds automatically, so the MCP server recovers quickly. What you lose:

- OAuth state (`oauth.db`), which signs every client out. A client may still present the `client_id` the old `oauth.db` issued, and its sign-in then stops at a "This sign-in can't continue" page until you clear its stored sign-in for this server; the remote guide's [Troubleshooting](./deploy/remote/README.md#troubleshooting) lists the steps for each client.
- The earlier versions of notes the server kept (`history.db`). Obsidian Sync's version history is unaffected.
- Accumulated Docker logs and the server's log files (`/data/logs`).
- Anything manually installed on the VM outside of IaC (ad-hoc `apt install`, Tailscale, cron jobs, etc.).

**Tailscale note:** If using `SSH_CIDRS=none` (Tailscale-only SSH), the new VM won't have Tailscale. Temporarily set `SSH_CIDRS=0.0.0.0/0` for the replacement deploy, SSH in to reinstall Tailscale, then set `SSH_CIDRS=none` and redeploy. See [SSH Hardening with Tailscale](#ssh-hardening-with-tailscale-optional).

**Adding a personal SSH key (no rotation):** To SSH with an additional key without touching SST, add it to `authorized_keys` directly:

```bash
ssh -i ~/.ssh/vault-cortex ubuntu@<lightsailIp> \
  "cat >> ~/.ssh/authorized_keys" < ~/.ssh/id_ed25519.pub
```

### Rotating `MCP_AUTH_TOKEN`

Rotation ends every OAuth session and signs every browser out of the dashboard. The gateway answers each connected client's old token with `403`, which clients don't treat as a sign-in prompt, so reconnect each client to send it back through the consent page. Clients that use the token directly need the new value. To sign out one app and keep the others connected, use the dashboard's [Signed-in apps page](./deploy/remote/README.md#signed-in-apps) instead.

The token must stay in sync across four places: the SST secret (`npm run sst -- secret set McpAuthToken`), the GitHub repo secret, `~/.config/vault-cortex/.env` (which `npm run lightsail:up` copies to the instance), and the instance `.env`. CI writes the instance `.env` from the GitHub secret on every deploy, so the laptop rotation procedure is:

```bash
NEW_TOKEN=$(openssl rand -hex 32)
npm run sst -- secret set McpAuthToken "$NEW_TOKEN"
gh secret set MCP_AUTH_TOKEN --body "$NEW_TOKEN"
# Set MCP_AUTH_TOKEN to the same value in ~/.config/vault-cortex/.env.
# Then dispatch force_deploy.yml (Force Deploy) — CI takes care of the rest.
```

### Don't fork-deploy without re-staging

Forks don't inherit GitHub Actions variables or secrets, and the OIDC role is scoped to both a specific AWS account and repo. Before using the deploy or release workflows, provision your own AWS infrastructure and configure your fork's variables — see [GitHub OIDC setup](#github-oidc-setup-for-forkers) and [CI/CD configuration](#cicd-configuration) above.

---

## Hardening

Two optional hardening layers for the reference deployment: restrict SSH to a private network, and take port 8000 off the public internet. Each is reversible, with bootstrap and rollback steps. A custom domain behind Cloudflare has a third, under Custom Domain: [Refuse clients that skip the CDN](#refuse-clients-that-skip-the-cdn-optional).

### SSH Hardening with Tailscale (Optional)

By default, SSH (port 22) is open to all IPs on the Lightsail firewall. For production or public-facing deployments, restrict SSH to your Tailscale network.

#### How it works

Tailscale creates a WireGuard mesh network between your devices. Traffic between Tailscale nodes flows through the `tailscale0` interface, which **bypasses** the Lightsail public-IP firewall entirely. By blocking port 22 on the firewall, public SSH is cut off while SSH via the Tailscale IP continues to work.

#### Setup

**Prerequisites:** Tailscale installed on your laptop/phone (client) and the Lightsail VM (server).

**1. Install Tailscale on the Lightsail VM** (one-time, via SSH):

```bash
ssh -i ~/.ssh/vault-cortex ubuntu@<lightsailIp>
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --auth-key=<YOUR_AUTH_KEY> --hostname=vault-cortex --advertise-tags=tag:server --reset
```

Use a **reusable, non-expiring** auth key from <https://login.tailscale.com/admin/settings/keys> with tag `tag:server`. The `--reset` flag clears any prior registration state. Do NOT use `--ssh` (that replaces OpenSSH with Tailscale SSH — we want standard SSH over the Tailscale network).

**2. Verify Tailscale SSH** from your laptop:

```bash
ssh -i ~/.ssh/vault-cortex ubuntu@vault-cortex
```

This connects via MagicDNS. You can also use the Tailscale IP directly (`100.x.y.z` from `tailscale status`).

**3. Close public SSH** — add `SSH_CIDRS=none` to `~/.config/vault-cortex/.env`, then deploy:

```bash
npm run deploy
```

This blocks port 22 on the Lightsail firewall (non-routable CIDR — same mechanism as [`MCP_PORT_CIDRS`](#port-8000-hardening-optional)). SSH via the public IP is now blocked; SSH via Tailscale continues to work. Keep the line in the file: every deploy sets the firewall from the current value, and an unset `SSH_CIDRS` reopens port 22.

**4. Update local dev** — add to `~/.config/vault-cortex/.env`:

```bash
LIGHTSAIL_SSH_HOST=vault-cortex
```

Now `npm run lightsail:up` connects via Tailscale instead of the public IP.

#### CI/CD with Tailscale

The deploy workflow supports optional Tailscale connectivity for SSH steps. Gated by the presence of `TAILSCALE_SSH_HOST` — if not set, CI uses the public IP (default behavior).

**GitHub repo settings:**

| Type   | Name                            | Value                                               |
| ------ | ------------------------------- | --------------------------------------------------- |
| Secret | `TAILSCALE_SSH_HOST`            | `vault-cortex` (MagicDNS) or the Tailscale IP       |
| Secret | `SSH_CIDRS`                     | `none` (blocks port 22 on the public firewall)      |
| Secret | `TAILSCALE_OAUTH_CLIENT_ID`     | From Tailscale admin → Settings → Trust Credentials |
| Secret | `TAILSCALE_OAUTH_CLIENT_SECRET` | (same)                                              |

**Tailscale admin setup:**

1. Create an OAuth client at Tailscale admin → Settings → Trust Credentials → +Credential → OAuth → Continue — scopes: Devices Core (Read + Write) + Auth Keys (Write), tag: `tag:ci`
2. Add tag owners and ACL grants in <https://login.tailscale.com/admin/acls>:

   ```json
   {
     "tagOwners": {
       "tag:server": ["autogroup:owner"],
       "tag:ci": ["autogroup:owner"]
     },
     "grants": [
       { "src": ["autogroup:owner"], "dst": ["*"], "ip": ["*"] },
       { "src": ["tag:ci"], "dst": ["tag:server"], "ip": ["22"] }
     ]
   }
   ```

CI nodes are ephemeral (auto-removed after inactivity) thanks to the OAuth client auth method.

#### SSH_CIDRS reference

`SSH_CIDRS` accepts any of these values:

| Value                          | Effect                                               |
| ------------------------------ | ---------------------------------------------------- |
| (unset)                        | `0.0.0.0/0` — open to all (default, backward-compat) |
| `none`                         | Port 22 set to non-routable CIDR (Tailscale-only)    |
| `100.64.0.0/10`                | Tailscale CIDR only (belt-and-suspenders)            |
| `203.0.113.42/32`              | Single IP (e.g., home IP)                            |
| `100.64.0.0/10,203.0.113.0/24` | Multiple CIDRs (comma-separated)                     |

#### Fresh VM bootstrap (chicken-and-egg)

If the VM is replaced (key rotation, bundle upgrade) and `SSH_CIDRS=none`, port 22 is blocked on the public IP — but Tailscale isn't yet running on the new VM. Recovery:

1. Temporarily set `SSH_CIDRS=0.0.0.0/0` (or remove the variable)
2. Deploy — port 22 re-opens
3. SSH in, install Tailscale, authenticate with the reusable auth key
4. Set `SSH_CIDRS=none` and redeploy

#### Rollback

To revert to public SSH at any time:

```bash
# Re-open port 22 via SST (no SSH needed — runs from your laptop).
# First delete SSH_CIDRS=none from ~/.config/vault-cortex/.env, or the next deploy closes it again.
npm run deploy
```

Or via AWS CLI for immediate effect (overwritten on next SST deploy). This command replaces every firewall rule, so it sets both ports. If you restrict port 8000 with `MCP_PORT_CIDRS`, replace its `0.0.0.0/0` with your configured CIDRs (`192.0.2.1/32` for `none`), or the command reopens port 8000 to the internet:

```bash
aws lightsail put-instance-public-ports \
  --instance-name vault-cortex-<stage> \
  --port-infos '[{"protocol":"tcp","fromPort":22,"toPort":22,"cidrs":["0.0.0.0/0"]},{"protocol":"tcp","fromPort":8000,"toPort":8000,"cidrs":["0.0.0.0/0"]}]'
```

### Port 8000 Hardening (Optional)

By default, port 8000 is open to all IPs on the Lightsail firewall. API Gateway provides TLS for MCP client traffic, but the port itself is plain HTTP. Leaving it open has two costs:

- **Plain-HTTP exposure** — anyone who discovers the Lightsail IP (scanning, Shodan, historical records) can reach the port directly, without API Gateway's TLS.
- **Shared client identity** — while the port is open, the reference configuration trusts no forwarding header, because a request that bypasses the gateway could otherwise claim any client IP and mint itself a fresh rate-limit bucket. Every visitor through the gateway therefore shares the gateway's bucket. Every bucket key is a real client IP only once the gateway is the sole way in — port 8000 closed, the tunnel hostname locked to the gateway, and `TRUST_FORWARDED_HOPS` set.

With `ORIGIN_URL` and `MCP_PORT_CIDRS`, you can route API Gateway through a tunnel or reverse proxy and block direct access to port 8000. That setup adds a proxy hop — the **Client-IP trust with ORIGIN_URL** callout at the end of **How it works**, just below, has the settings to adjust.

#### How it works

`ORIGIN_URL` tells API Gateway where to route MCP traffic. When set, API Gateway sends requests to this URL instead of `http://<lightsail-ip>:8000`. The URL can be a Cloudflare Tunnel, Caddy reverse proxy, Tailscale Funnel, or any HTTPS frontend that proxies to `localhost:8000` on the Lightsail instance.

`MCP_PORT_CIDRS` controls port 8000 on the Lightsail firewall — same format as `SSH_CIDRS`. Set to `none` to block all direct access (traffic flows through the tunnel/proxy instead). Lightsail requires the port entry to exist — removing it would trigger an `InstancePublicPorts` replacement — so `none` sets it to a non-routable CIDR (`192.0.2.1/32`, RFC 5737 TEST-NET) that no real source IP matches. The port still appears in `get-instance-port-states` but is effectively unreachable.

`BIND_ADDRESS=127.0.0.1` publishes the container's port on the instance's loopback only. The firewall filters only the public address, so without `BIND_ADDRESS` the port still answers on any other interface the instance has, such as a Tailscale address.

A tunnel or proxy installed on the instance itself, as step 2 installs `cloudflared`, reaches `localhost:8000` either way. One running in its own container can't reach the instance's loopback, so give it a shared Docker network with the server's container instead of the published port.

Together:

- `ORIGIN_URL` provides the alternative path
- `MCP_PORT_CIDRS=none` blocks the direct path
- `BIND_ADDRESS=127.0.0.1` also blocks the direct path on interfaces the firewall does not filter
- `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true` lets the alternative path admit the gateway alone

> **Client-IP trust with ORIGIN_URL:** API Gateway reports the visitor only in the [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header and sends no `X-Forwarded-For`, so `TRUST_FORWARDED_HOPS` is what finds the visitor; `TRUST_PROXY_HOPS` only sets how many `X-Forwarded-For` hops feed the fallback client IP, used when `Forwarded` is ignored or gives no client address. A gateway that requires the CDN's client certificate sends `Forwarded` with no `for=` entry, so there the CDN writes the visitor into `CDN-Client-IP`, which `TRUST_CDN_CLIENT_IP_HEADER` reads before the other two settings (the table's last row). Pick the row that matches the instance:
>
> | What sits in front of the instance                                                                                                                                 | `TRUST_PROXY_HOPS` | `TRUST_FORWARDED_HOPS` | Client IP is                      |
> | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | ---------------------- | --------------------------------- |
> | API Gateway directly (no `ORIGIN_URL`): port 8000 stays open to the gateway, and so to everyone                                                                    | `0`                | `0`                    | the socket peer                   |
> | Gateway → tunnel/proxy that admits any client                                                                                                                      | `1`                | `0`                    | the gateway's address             |
> | Gateway → tunnel/proxy that admits only the gateway                                                                                                                | `1`                | `1`                    | the visitor                       |
> | Gateway → a frontend that cannot check headers (Tailscale Funnel)                                                                                                  | `1`                | `0`                    | the gateway's address             |
> | Proxied Cloudflare record → gateway that requires the CDN's client certificate → tunnel/proxy that admits only the gateway, with `TRUST_CDN_CLIENT_IP_HEADER=true` | `1`                | `1`                    | the visitor, from `CDN-Client-IP` |
>
> Where the client IP is the visitor, it comes from `Forwarded` (from `CDN-Client-IP` on the certificate row) and `TRUST_PROXY_HOPS` is not consulted. On the `0` rows the header is ignored and the client IP is what `TRUST_PROXY_HOPS` resolves: behind the gateway, the gateway's own address, because it sends no `X-Forwarded-For`; at `0`, the connection's own address. Without `ORIGIN_URL` the gateway reaches the instance through its public port, so the port stays open and anyone reaching it directly can write either header; the compose file therefore defaults both settings to `0`, and the client IP is the socket peer (the gateway, or a direct visitor), which nothing a client sends can change.
>
> - **A tunnel hostname that admits any client** lets anyone reaching it directly write their own `Forwarded` header and pick their OAuth rate-limit bucket — hence `0` until it admits only the gateway. Steps 5–7 below close it with an Access service token before the gateway routes through it; step 10 sets the values.
> - **Other frontends** (Caddy, nginx) can enforce the same check: `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true` makes the gateway send `CF-Access-Client-Id` / `CF-Access-Client-Secret` on every request, so reject requests without your two values (Caddy: a `header` matcher on `handle`; nginx: an `if` on `$http_cf_access_client_secret`).
> - **`TRUST_PROXY_HOPS` counts the tunnel alone.** The tunnel appends the address that connected to it, so `1` reads that address. A higher count would read the element before it, which a client calling the tunnel hostname directly writes itself.
> - **With `0`, every visitor shares one rate-limit bucket** (the gateway's address), but no visitor can pick their bucket — nothing a client sends changes it. Each OAuth endpoint allows five requests a minute per bucket, so five a minute from anyone to `/token` or `/authorize` blocks every client's token refresh or sign-in; a deployment that sees such traffic needs the hardening on this page.
> - **Behind a CDN, the visitor comes from `CDN-Client-IP`** once step 6 of [Refuse clients that skip the CDN](#refuse-clients-that-skip-the-cdn-optional) is done. Until then keep `TRUST_FORWARDED_HOPS=1` and leave `TRUST_CDN_CLIENT_IP_HEADER` off. Without the certificate requirement, `1` reads the CDN's address for CDN traffic and a direct client's own, while `2` would read an entry that a client connecting to the gateway directly writes itself.

#### Example: Cloudflare Tunnel

Cloudflare Tunnel (`cloudflared`) establishes an outbound-only connection from the Lightsail host to Cloudflare's edge. No inbound ports required — port 8000 is blocked on the firewall (non-routable CIDR). The tunnel hostname serves as the HTTPS endpoint.

**Prerequisites:** A free [Cloudflare account](https://dash.cloudflare.com/sign-up) with at least one domain using Cloudflare's nameservers. The tunnel routes through a subdomain on that domain (e.g., `tunnel.yourdomain.dev`).

**1. Create a tunnel** in the [Cloudflare dashboard](https://dash.cloudflare.com/):

Go to Networking → Tunnels → **Create a tunnel** and name it (e.g., `vault-cortex`). Cloudflare generates a tunnel token.

**2. Install `cloudflared` on the Lightsail VM** (one-time, via SSH):

```bash
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
  | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null

echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] \
  https://pkg.cloudflare.com/cloudflared $(lsb_release -cs) main" \
  | sudo tee /etc/apt/sources.list.d/cloudflared.list

sudo apt-get update && sudo apt-get install -y cloudflared
sudo cloudflared service install <TUNNEL_TOKEN>
```

After install, `cloudflared` runs as a systemd service, survives reboots, and is invisible to the Docker stack.

**3. Configure the tunnel route** in the Cloudflare dashboard:

On the tunnel's **Routes** tab, select **Add route** → **Published application**:

- Subdomain: your chosen subdomain (e.g., `tunnel`)
- Domain: select your Cloudflare-managed domain
- Service URL: `http://localhost:8000`

**4. Verify the tunnel** before steps 5–7 restrict it to API Gateway:

```bash
curl https://<subdomain>.<yourdomain>/healthz
# Should return 200 OK
```

The tunnel hostname is a public HTTPS endpoint. Steps 5–7 restrict it to API Gateway with a [Cloudflare Access service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) _before_ the gateway routes through it: the gateway presents the token on every request and the tunnel hostname refuses everything else. Restricting it first means the container never trusts a `Forwarded` header that arrived through a tunnel anyone could reach, and nothing goes dark in between — clients keep using port 8000 until step 8.

**5. Create a service token** in [Zero Trust](https://one.dash.cloudflare.com/) → Access controls → Service credentials → Service Tokens → **Create Service Token**. Name it (e.g., `vault-cortex-api-gateway`) and choose a duration that does not expire: once the token expires, the tunnel refuses the gateway and every client loses access. Copy the Client ID and Client Secret; the secret is shown once. Store both as SST secrets:

```bash
npm run sst -- secret set OriginAccessClientId "<client-id>"
npm run sst -- secret set OriginAccessClientSecret "<client-secret>"
```

**6. Lock the tunnel hostname** in Zero Trust → Access controls → Applications → **Create new application** → Self-hosted and private:

- Application domain: the tunnel hostname (`<subdomain>.<yourdomain>`)
- Add a policy with Action **Service Auth**; under Include, choose Selector **Service Token** and pick the token from step 5
- Save the application

Then, in Zero Trust → Access controls → Access settings → Manage service tokens, turn on [**Strict service token authentication**](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#strict-service-token-authentication), so that only Service Auth policies admit a request that carries a service token. Cloudflare organizations created since October 5, 2026 have it on already.

**7. Verify the lock:**

```bash
# Without the token — Access refuses it (403 from Cloudflare)
curl -o /dev/null -w "%{http_code}\n" https://<subdomain>.<yourdomain>/healthz

# With the token — 200 (what API Gateway will send)
curl -H "CF-Access-Client-Id: <client-id>" -H "CF-Access-Client-Secret: <client-secret>" https://<subdomain>.<yourdomain>/healthz
```

**8. Route through the tunnel and block port 8000** — add `ORIGIN_URL=https://<subdomain>.<yourdomain>`, `MCP_PORT_CIDRS=none`, and `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true` to `~/.config/vault-cortex/.env` (for CI deploys, the `ORIGIN_URL` and `MCP_PORT_CIDRS` repo secrets and the `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED` Variable), then deploy:

```bash
npm run deploy
```

Keep the three settings in the file: a deploy without them routes the gateway back to port 8000 and reopens the port.

**9. Verify the new path:**

```bash
# Direct access — should timeout (port blocked on firewall)
curl --connect-timeout 5 http://<lightsailIp>:8000/healthz

# API Gateway, or your custom domain — 200 (routed through the locked tunnel with the service token)
curl https://<api-gateway-url>/healthz
```

**10. Set the instance's client-IP trust and loopback bind** in `~/.config/vault-cortex/.env` (repo Variables for CI deploys), then redeploy the instance (`npm run lightsail:up` or a CI deploy):

- `TRUST_FORWARDED_HOPS=1` (see the **Client-IP trust with ORIGIN_URL** callout under [How it works](#port-8000-hardening-optional)). If the gateway's custom domain is a proxied Cloudflare record, [Refuse clients that skip the CDN](#refuse-clients-that-skip-the-cdn-optional) sets `TRUST_CDN_CLIENT_IP_HEADER` to give each visitor's own address
- `TRUST_PROXY_HOPS=1`
- `BIND_ADDRESS=127.0.0.1`

If one of these is already in the file, such as `TRUST_FORWARDED_HOPS=0` set while the tunnel was open, change that line instead of adding a second one.

To check the bind, run `docker port vault-cortex` on the instance over SSH; it prints `8000/tcp -> 127.0.0.1:8000`. Then confirm the gateway still answers: `curl https://<api-gateway-url>/healthz` (or your custom domain) returns `{"ok":true}`.

**Already running `ORIGIN_URL` with an open tunnel?** Until the lock exists, keep `TRUST_FORWARDED_HOPS=0` — the open tunnel hostname passes any client-written `Forwarded` header through unverified. To lock it:

1. Create and apply the service token (steps 5–7)
2. Redeploy with `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true` (step 8)
3. Verify the new path (step 9)
4. Set the trust values (step 10)

#### MCP_PORT_CIDRS reference

`MCP_PORT_CIDRS` accepts any of these values:

| Value             | Effect                                                     |
| ----------------- | ---------------------------------------------------------- |
| (unset)           | `0.0.0.0/0` — open to all (default, backward-compat)       |
| `none`            | Port 8000 set to non-routable CIDR (use with `ORIGIN_URL`) |
| `<your-ip>/32`    | Single IP (e.g., your home IP)                             |
| `<cidr1>,<cidr2>` | Multiple CIDRs (comma-separated)                           |

#### Fresh VM bootstrap

If the VM is replaced (key rotation, bundle upgrade) and `MCP_PORT_CIDRS=none`, port 8000 is blocked — but `cloudflared` isn't running on the new VM yet. Recover from your laptop, because a CI deploy would re-apply the `SSH_CIDRS`, `ORIGIN_URL` and `MCP_PORT_CIDRS` secrets that steps 2 and 7 override:

1. Reset the instance settings: remove `BIND_ADDRESS`, set `TRUST_FORWARDED_HOPS` and `TRUST_PROXY_HOPS` to `0` and `TRUST_CDN_CLIENT_IP_HEADER` to `false` in `~/.config/vault-cortex/.env`. Until step 7, the gateway reaches the new instance on its public port 8000.
2. Temporarily open both ports and disable tunnel routing:

   ```bash
   SSH_CIDRS=0.0.0.0/0 ORIGIN_URL= MCP_PORT_CIDRS=0.0.0.0/0 npm run deploy
   ```

3. Deploy the instance with `npm run lightsail:up`.
4. SSH in via public IP, install Tailscale (see [SSH Hardening](#ssh-hardening-with-tailscale-optional))
5. Install `cloudflared` using step 2 of [Port 8000 Hardening](#port-8000-hardening-optional), including its apt repository and key, and register with the existing tunnel token.
6. Verify the locked tunnel using the service-token request in step 7 of [Port 8000 Hardening](#port-8000-hardening-optional).
7. Re-harden (drop `ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true` if the tunnel hostname is not locked with a service token):

   ```bash
   SSH_CIDRS=none ORIGIN_URL=https://<subdomain>.<yourdomain> MCP_PORT_CIDRS=none ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED=true npm run deploy
   ```

8. Set the trust values and `BIND_ADDRESS=127.0.0.1` again and redeploy the instance (step 10 of [Port 8000 Hardening](#port-8000-hardening-optional)).

The tunnel token doesn't change when the VM is replaced — it's tied to the Cloudflare tunnel resource, not the host.

#### Rollback

To revert to direct port 8000 access at any time:

1. Reset the instance: remove `BIND_ADDRESS`, set `TRUST_FORWARDED_HOPS` and `TRUST_PROXY_HOPS` to `0` and `TRUST_CDN_CLIENT_IP_HEADER` to `false` in `~/.config/vault-cortex/.env` (or the repo Variables), then redeploy the instance (`npm run lightsail:up` or a CI deploy). The trust values assume the gateway is the only way in, which stops being true once the port reopens.
2. Route the gateway back. The deploy refuses to run while `BIND_ADDRESS` is still set:

   ```bash
   # Remove ORIGIN_URL and re-open port 8000 (no SSH needed — runs from your laptop).
   # First delete ORIGIN_URL, MCP_PORT_CIDRS, and ORIGIN_ACCESS_SERVICE_TOKEN_ENABLED
   # from ~/.config/vault-cortex/.env (for CI deploys, the matching repo secrets
   # and Variables), or the next deploy restores them.
   npm run deploy
   ```

Or, in place of step 2's deploy, change the firewall at once with the AWS CLI (overwritten on the next SST deploy). This command replaces every firewall rule, so it sets both ports. If you restrict SSH with `SSH_CIDRS`, replace port 22's `0.0.0.0/0` with your configured CIDRs (`192.0.2.1/32` for `none`), or the command reopens SSH to the internet:

```bash
aws lightsail put-instance-public-ports \
  --instance-name vault-cortex-<stage> \
  --port-infos '[{"protocol":"tcp","fromPort":22,"toPort":22,"cidrs":["0.0.0.0/0"]},{"protocol":"tcp","fromPort":8000,"toPort":8000,"cidrs":["0.0.0.0/0"]}]'
```

Once step 1 and either firewall change are done, the direct `curl http://<lightsailIp>:8000/healthz` under [Verify](#verify) answers again.

---

## Custom Domain (Optional)

A custom domain (e.g. `mcp.example.com`) replaces the gateway's auto-generated `execute-api` URL with your own hostname, and MCP clients that take a connector icon from the URL's domain then show your site's favicon. DNS stays with your provider; SST creates only the API Gateway domain, from a certificate you already hold.

**1. Get an ACM certificate** in the API's region that covers the domain: add its DNS validation record at your DNS provider, and wait for status **Issued**.

**2. Deploy with the domain configured.** Set `CUSTOM_DOMAIN` and `CUSTOM_DOMAIN_CERT_ARN` together in `~/.config/vault-cortex/.env` (repo secrets for CI deploys), then run `npm run deploy` and `npm run lightsail:up`.

**3. Point DNS at the gateway:** create a CNAME from the domain to the gateway's target hostname, which this command prints:

```bash
aws apigatewayv2 get-domain-name --domain-name mcp.example.com \
  --query 'DomainNameConfigurations[0].ApiGatewayDomainName' --output text
```

Then check that `curl https://mcp.example.com/healthz` returns `{"ok":true}`.

**4. Move clients to the custom domain.** `PUBLIC_URL` now follows the custom domain unless you pin it, so a client still on the `execute-api` URL is rejected on its next request until it reconnects on the custom domain and consents once. To stage the cutover, pin `PUBLIC_URL` to the `execute-api` URL (a repo secret, or `~/.config/vault-cortex/.env` for a laptop deploy) until the CNAME resolves, then clear it and redeploy (`npm run deploy` and `npm run lightsail:up` for a laptop deploy).

**5. Close the default hostname (optional)** once every client has moved: set `DISABLE_EXECUTE_API_ENDPOINT=true` in `~/.config/vault-cortex/.env` (a repo Variable for CI deploys) and redeploy the gateway (`npm run deploy` or a CI deploy). A client still on the `execute-api` URL then fails to connect until it is re-pointed.

### Refuse clients that skip the CDN (Optional)

With a proxied Cloudflare record in front of the domain, the gateway still answers clients that connect to its target hostname directly, even with the default hostname closed. Requiring a client certificate that only Cloudflare holds (mutual TLS) makes Cloudflare the only way in, and lets the server take each visitor's address from Cloudflare (step 6).

Before you start:

- **Close the default hostname** (step 5 above).
- **Check that ACM issued the certificate in `CUSTOM_DOMAIN_CERT_ARN`.** For an imported one, API Gateway also asks for a certificate that proves you own the domain, which the deploy does not send.

Follow the steps in order: a gateway that requires a certificate Cloudflare does not present yet locks every client out.

1. In a folder outside the repository, create a certificate authority and a client certificate that it signs:

   ```bash
   openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 7300 \
     -subj "/CN=MCP gateway client CA" -addext "basicConstraints=critical,CA:TRUE" \
     -keyout ca.key -out ca.pem

   openssl req -new -newkey rsa:2048 -nodes -sha256 \
     -subj "/CN=mcp.example.com" -keyout client.key -out client.csr

   printf 'basicConstraints=CA:FALSE\nextendedKeyUsage=clientAuth\n' > client.ext

   openssl x509 -req -in client.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
     -sha256 -days 7300 -extfile client.ext -out client.pem
   ```

   Anyone who holds `ca.key` or `client.key` can reach the gateway without Cloudflare. Delete `ca.key` now and `client.key` after step 2.

2. In the Cloudflare dashboard, have Cloudflare present the client certificate to the gateway:
   - Check that the domain's SSL/TLS encryption mode is **Full** or **Full (strict)**. Cloudflare presents no certificate in the other modes.
   - Under SSL/TLS → Origin Server → Authenticated Origin Pulls → **Per-hostname**, upload `client.pem` and `client.key` and associate them with `mcp.example.com` ([Cloudflare's guide](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/set-up/per-hostname/)).
   - Wait until Cloudflare shows the certificate as active.

3. Upload the authority to a private S3 bucket in the gateway's AWS account that the credentials you deploy with can read:

   ```bash
   aws s3 cp ca.pem s3://<bucket>/mcp-client-ca.pem
   ```

4. Add `CUSTOM_DOMAIN_TRUSTSTORE_URI=s3://<bucket>/mcp-client-ca.pem` to `~/.config/vault-cortex/.env` (a repo secret for CI deploys) and redeploy the gateway (`npm run deploy` or a CI deploy). Every client gets 403 for about three minutes while API Gateway applies the change. Set it everywhere you deploy from: a deploy without it lets every client in again.

5. Once the deploy has finished, check both routes. The `aws` command under **Point DNS at the gateway** prints the target hostname:

   ```bash
   # Through Cloudflare — {"ok":true}
   curl https://mcp.example.com/healthz

   # Straight to the gateway — "Connection reset by peer"
   curl --connect-to mcp.example.com:443:<target-hostname>:443 https://mcp.example.com/healthz
   ```

   If the request through Cloudflare fails, Cloudflare is not presenting a certificate the gateway trusts. Check the encryption mode, the certificate's status and its hostname from step 2, or stop requiring the certificate as described below.

6. If the instance is behind a tunnel or proxy that admits only the gateway, have Cloudflare write each visitor's address into `CDN-Client-IP`:
   1. Create a Request Header Transform Rule (Rules → Overview → Create rule; [Cloudflare's guide](https://developers.cloudflare.com/rules/transform/request-header-modification/)): operation **Set**, which replaces any copy a client sent, header name `CDN-Client-IP`, value `to_string(ip.src)`, on **All incoming requests**. When the tunnel hostname is in the same zone, exclude it with a custom filter such as `http.host ne "tunnel.example.com"`, because the gateway's own requests to the tunnel pass through Cloudflare. Never scope the rule to the gateway's hostname alone: a client that spells the Host header in another letter case skips it.
   2. Set `TRUST_CDN_CLIENT_IP_HEADER=true` and `TRUST_FORWARDED_HOPS=1` and redeploy the instance (step 10 of [Port 8000 Hardening](#port-8000-hardening-optional)).
   3. Check the rule: through Cloudflare, run `curl -H "CDN-Client-IP: 192.0.2.1" "https://mcp.example.com/authorize?client_id=check"` and read the `clientIp` of the `oauth_request_refused` line it logs ([Filtering with jq](#filtering-with-jq)). It must be your own address:
      - If it is the made-up one, the rule did not replace the header: set `TRUST_CDN_CLIENT_IP_HEADER=false`, redeploy the instance (`npm run lightsail:up` or a CI deploy) and fix the rule.
      - If it is the gateway's address, the rule also matches the gateway's requests to the tunnel hostname: exclude that hostname.

While the gateway requires the certificate:

- **Keep the DNS record proxied and the hostname associated.** A DNS-only record, or a removed association, locks every client out.
- **To replace a leaked key,** repeat steps 1 to 4 with a new name for the S3 file, because the gateway reads the file only when the setting changes. Clients are locked out from step 2 until step 4 finishes.
- **Keep the Cloudflare rule while `TRUST_CDN_CLIENT_IP_HEADER` is on.** Without it, a client's own `CDN-Client-IP` header reaches the server and chooses its rate-limit bucket.
- **To stop requiring the certificate,** set `TRUST_CDN_CLIENT_IP_HEADER` back to `false` and redeploy the instance (`npm run lightsail:up` or a CI deploy), then remove `CUSTOM_DOMAIN_TRUSTSTORE_URI` everywhere you set it and redeploy the gateway (`npm run deploy` or a CI deploy).

---

## Troubleshooting

- **Every request gets `403`, `<apiUrl>/healthz` included** — `/healthz` needs no token, so the request is refused before it reaches the server. Check both places that can refuse it:
  - **The tunnel:** look in Zero Trust for an expired service token. To replace it, create and store a new one (step 5 of [Port 8000 Hardening](#port-8000-hardening-optional)) and choose it in the existing application's policy. Then redeploy the gateway (`npm run deploy` or a CI deploy) so that it sends the new token.
  - **The custom domain, if it requires a client certificate:** let a running deploy finish, because turning the requirement on refuses every client for about three minutes. Otherwise make the checks in step 5 of [Refuse clients that skip the CDN](#refuse-clients-that-skip-the-cdn-optional).
- **Every MCP request gets `403` while `<apiUrl>/healthz` answers** — the Lambda authorizer is rejecting every OAuth token. MCP clients refresh a token after a 401, not a 403, so the 403 itself never triggers a refresh. To find the cause, send `MCP_AUTH_TOKEN` itself: `curl -H "Authorization: Bearer <your-MCP_AUTH_TOKEN>" <apiUrl>/mcp`.
  - **`405` — the token works:** the Lambda and Express disagree on `PUBLIC_URL`. The Lambda derives its value at `sst deploy` (the `PUBLIC_URL` env var, else `CUSTOM_DOMAIN`, else the gateway URL). Express reads the instance `.env`, which CI and `npm run lightsail:up` write by the same rule, so a mismatch means that file was edited by hand or written by an older deploy. Re-run the deploy, or `npm run lightsail:up`, so both derive the same value, then reconnect each client that still gets `403`: its token was issued for the other URL.
  - **`401` or `403` — the token is rejected too:** the `McpAuthToken` secret and the instance `.env` hold different tokens. Give all four copies listed under [Rotating `MCP_AUTH_TOKEN`](#rotating-mcp_auth_token) the same value, then redeploy the gateway (`npm run deploy` or a CI deploy), because only a deploy copies the secret to the parameter the authorizer reads. If a `403` remains, the `auth_failed` lines in the authorizer's CloudWatch log say why.
- **The container stops with `First sync failed with N file(s) still waiting to download` in its logs** — files in your Obsidian Sync vault haven't downloaded to the server yet, and two-way sync without them would delete them from your other devices. This usually follows a change to `SYNC_FILE_TYPES` or `SYNC_EXCLUDED_FOLDERS`, or an update that adds a type to the `SYNC_FILE_TYPES` default. Follow the remote guide's [Troubleshooting](./deploy/remote/README.md#troubleshooting) entry. On this deployment, set `SYNC_MODE` or `SYNC_FILE_TYPES` in `~/.config/vault-cortex/.env` (the repo Variables for CI deploys), then redeploy the instance (`npm run lightsail:up` or a CI deploy).
- **`npm run deploy` errors with `SecretMissingError`** — set the secret first (one-time setup step 3).
- **`curl <lightsailIp>` hangs** — use `:8000`. The firewall only allows ports 22 and 8000 by default (port 22 may be blocked if `SSH_CIDRS=none`, port 8000 may be blocked if `MCP_PORT_CIDRS=none`).
- **`curl http://<lightsailIp>:8000/healthz` gets `Connection refused`** — `BIND_ADDRESS=127.0.0.1` publishes port 8000 on loopback only. Check the server over SSH with `curl http://localhost:8000/healthz`, or follow [Rollback](#rollback-1) under Port 8000 Hardening to publish the port on every address again.
- **`scp` / `ssh` fails with `Permission denied (publickey)`** — your local SSH key doesn't match what SST deployed to the Lightsail KeyPair. Restore the matching `~/.ssh/vault-cortex` private key from your secure copy. Replacing the deployed key can replace the VM; follow [Rotating SSH keys](#rotating-ssh-keys) for a planned rotation. To also use your personal key, add it post-provision: `ssh -i ~/.ssh/vault-cortex ubuntu@<IP> "cat >> ~/.ssh/authorized_keys" < ~/.ssh/id_ed25519.pub`.
- **`docker: command not found` on `lightsail:up`** — cloud-init hasn't finished installing Docker. The script waits up to 120s automatically; if it still times out, SSH in and check `tail /var/log/cloud-init-output.log`.
- **Host key changed warning** — the Lightsail instance was replaced (e.g. `bundleId` changed in `sst.config.ts`). The deploy key convention prevents key-change replacements, but other properties can still trigger it. Run `ssh-keygen -R <lightsailIp>` and retry.
