# Recovery

What to do when the Lightsail VM is lost — and what to do when you need to
replace it on purpose. Companion to `sst.config.ts`.

## What's protecting the VM

Four layers cover different failure classes:

| Layer                                 | What it does                                                                                                              | Where                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| App-level `protect: true`             | Refuses `sst remove` and `sst dev` on the stage before any resource is touched                                            | `sst.config.ts` `app()`       |
| Resource-level `protect: true`        | Refuses any Pulumi op that would destroy/replace the Instance                                                             | `sst.config.ts` instance opts |
| Resource-level `retainOnDelete: true` | If SST ever does decide to delete (`sst remove` once `protect` is cleared), orphan the AWS resource instead of destroying | `sst.config.ts` instance opts |
| Lightsail auto-snapshot               | Daily disk image at 03:00 UTC, 7-day rolling retention                                                                    | `addOn` on the Instance       |

The auto-snapshot is the only one that protects against AWS-side events
(hardware failure, AZ outage) and against in-VM mistakes (fat-finger
`rm -rf`, container compromise). The IaC seatbelts only protect against
Pulumi-driven replacement and `sst remove`.

## Snapshot policy

- **Cadence:** daily, fixed (Lightsail's auto-snapshot feature has no
  sub-daily option).
- **Retention:** 7 days rolling, automatically (Lightsail caps at 7).
- **What's captured:** the full boot disk — Docker volumes
  (`vault-cortex_vault_data`, `vault-cortex_mcp_index_data`,
  `vault-cortex_obsidian_config`),
  `/opt/vault-cortex/`, `/etc/`, cron, Tailscale state, anything you
  `apt install`ed in an SSH session. Everything except in-memory state.
- **What's not captured:** running container memory, transient connections.
- **Cost:** ~$0.50–1.50/mo at typical usage (snapshot storage is $0.05/GB-month
  on used disk space, not allocated; daily incremental deltas are small).
- **Security:** snapshots inherit account-level IAM access. Treat them as
  sensitive — the disk image contains `/opt/vault-cortex/.env` and
  `oauth.db`. Same handling discipline as the `.env` itself.

## Restore scenarios

The `npm run` commands in this guide load `~/.config/vault-cortex/.env` and
stop if it is missing. On a machine without it, create it first as in
[DEPLOY.md one-time setup](./DEPLOY.md#one-time-setup) step 2.

### Scenario A — VM alive, container crashed

Don't restore from snapshot. Just bring the stack back up.

```bash
ssh -i ~/.ssh/vault-cortex ubuntu@<static-ip>
cd /opt/vault-cortex
docker compose ps
docker compose up -d
curl -sf http://localhost:8000/healthz
```

### Scenario B — VM gone, restore from latest auto-snapshot

Lightsail auto-snapshots use a deterministic name format
(`<instance-name>-auto-<timestamp>`). Find the most recent one for your
stage:

```bash
STAGE=<your-stage>                                # e.g. "production"
INSTANCE_NAME="vault-cortex-${STAGE}"
export AWS_REGION=<deployment-region>             # AWS_REGION from ~/.config/vault-cortex/.env; us-east-1 if unset

aws lightsail get-auto-snapshots \
  --resource-name "${INSTANCE_NAME}" \
  --output json \
  | jq -r '.autoSnapshots[0].date'                # date of newest snapshot
```

Restore into a temporary name (Lightsail can't reuse the original name
while SST still has the old resource in state):

```bash
SNAPSHOT_DATE=<from above>
RESTORE_NAME="${INSTANCE_NAME}-restore-$(date +%s)"

aws lightsail create-instances-from-snapshot \
  --instance-names "${RESTORE_NAME}" \
  --availability-zone "${AWS_REGION}a" \
  --bundle-id medium_3_0 \
  --source-instance-name "${INSTANCE_NAME}" \
  --restore-date "${SNAPSHOT_DATE}" \
  --key-pair-name "vault-cortex-key-${STAGE}"

# Wait for the new instance to become running before reattaching IP.
aws lightsail get-instance --instance-name "${RESTORE_NAME}" \
  --query 'instance.state.name' --output text
```

Reattach the StaticIp (it survives independently of the instance):

```bash
STATIC_IP_NAME="vault-cortex-ip-${STAGE}"

aws lightsail detach-static-ip --static-ip-name "${STATIC_IP_NAME}" || true
aws lightsail attach-static-ip \
  --static-ip-name "${STATIC_IP_NAME}" \
  --instance-name "${RESTORE_NAME}"
```

Verify the stack is healthy on the restored VM:

```bash
ssh -i ~/.ssh/vault-cortex ubuntu@<static-ip>
cd /opt/vault-cortex && docker compose ps
curl -sf http://localhost:8000/healthz
```

Reconcile SST state so the next deploy uses the new instance — see
"Reconciling SST state after a restore" below. Apps you signed out since the
snapshot are signed in again, and apps that signed in or renewed since then
must sign in again; see
[Auth implications after any restore](#auth-implications-after-any-restore).

### Scenario C — VM gone AND the auto-snapshot has aged out

Auto-snapshots expire after 7 days. If the VM has been gone longer and
you have no manual snapshot, you're rebuilding from scratch:

```bash
# Remove the stale state entry (the existing state still claims the VM exists)
npm run sst -- state remove VaultCortexVm --stage "${STAGE}"
# Then a normal deploy provisions a fresh VM
npm run deploy -- --stage "${STAGE}"
```

You'll need to re-run the post-provision steps in
[DEPLOY.md → Deploy](./DEPLOY.md#deploy) (populate `.env`,
`docker compose up -d`, etc.). Vault content
repopulates automatically via Obsidian Sync on first `vault-cortex`
container start, and the FTS5 index rebuilds itself once the MCP
server boots.

OAuth state is gone, so every client must sign in again; see
[Auth implications after any restore](#auth-implications-after-any-restore).

## Intentional replace (bundle upgrade, etc.)

The `protect: true` seatbelt blocks any deploy that would replace the
Instance. Two approaches depending on how much state you want to preserve:

### Option A — Snapshot-based upgrade (recommended)

Preserves everything on disk: installed packages, Docker volumes,
credentials, SSH keys. The new instance is an exact copy at a larger
bundle. Running processes (tmux sessions, background jobs) do not
survive — only on-disk state carries over.

1. Stop Docker Compose (clean SQLite state for snapshot)
2. Create a manual snapshot of the current instance
3. Create a new instance from the snapshot at the larger bundle
4. Swap the static IP to the new instance
5. Open port 8000 on the new instance (Lightsail firewall rules don't
   carry over from snapshots)
6. If Tailscale is installed: reset state and re-authenticate (snapshot
   restore creates a duplicate node key)
7. Start Docker Compose and verify
8. Update `sst.config.ts` with the new `bundleId` (and `blueprintId`
   if the OS was upgraded in-place)
9. Remove the old instance from SST state:
   `npm run sst -- state remove VaultCortexVm --stage "${STAGE}"`
10. Import the new instance: add `import: "<instance-name>"` to the
    resource options in `sst.config.ts`, then
    `npm run deploy -- --stage "${STAGE}"`
11. Clean up the import: remove the `import` line, run
    `npm run sst -- refresh --stage "${STAGE}"`, then
    `npm run deploy -- --stage "${STAGE}"` again to confirm a clean no-diff
    deploy
12. Delete the old instance after verification

If the new instance name differs from the canonical name (`vault-cortex-<stage>`),
use Path 1 from "Reconciling SST state" below to rename it back before
reconciling — avoids permanent state drift.

### Option B — SST replace (clean provision)

Provisions a fresh instance from the `userData` bootstrap script. Simpler
but destroys all on-disk state: installed packages, Docker volumes,
`/opt/vault-cortex/.env`, SSH keys, and any ad-hoc tools (Tailscale,
Claude Code, etc.). Only use this if you don't have state worth preserving or
you're comfortable re-provisioning from scratch.

To intentionally replace (e.g. changing `bundleId`):

```bash
STAGE=<your-stage>                                # the name in .sst/stage

# 1. Take a manual snapshot first — the auto-snapshot from up to 23h ago
#    may not be recent enough for what you're about to do.
SNAPSHOT_NAME="pre-upgrade-$(date +%Y%m%d-%H%M%S)"
aws lightsail create-instance-snapshot \
  --instance-name "vault-cortex-${STAGE}" \
  --instance-snapshot-name "${SNAPSHOT_NAME}"

# 2. Lightsail creates the snapshot in the background. Repeat this until it
#    prints "available"; stop if it prints "error".
aws lightsail get-instance-snapshot \
  --instance-snapshot-name "${SNAPSHOT_NAME}" \
  --query 'instanceSnapshot.state' --output text

# 3. SST has no unprotect command. In sst.config.ts, remove `protect: true`
#    and `retainOnDelete: true` from the VaultCortexVm options, then deploy
#    with no other change so SST state drops both:
npm run deploy -- --stage "${STAGE}"

# 4. Make the change in sst.config.ts (e.g. bundleId: "large_3_0")
# 5. Deploy — this is the one and only time replacement is allowed.
npm run deploy -- --stage "${STAGE}"

# 6. Restore `protect: true` and `retainOnDelete: true`, then deploy once more
#    so the new instance is protected:
npm run deploy -- --stage "${STAGE}"
```

## Reconciling SST state after a restore

After Scenario B, AWS has a new instance with a different name, but SST's
state still references the old name. Two paths depending on how much
drift you're willing to keep:

**Path 1 — Rename the restored instance back to the canonical name.**
Lightsail can't rename in place, so this means a second snapshot of the
restored VM, then a fresh restore under the canonical name, then a
StaticIp re-attach. This restores the SST-state-matches-reality
invariant. Costs another ~5 minutes and a brief downtime window.

**Path 2 — Adopt the restored instance into state.**
Update `sst.config.ts` to point at the restored name (e.g. via a stage
override), run `npm run sst -- refresh` to pick up actual cloud state, then
deploy. SST state and AWS reality converge without further AWS-side changes.

For a personal single-stage setup, Path 1 is usually cleanest. For
production-style multi-stage, Path 2 is faster and avoids the second
downtime.

## Auth implications after any restore

- **Existing JWTs (6h)** keep working until they expire. Clients hold these
  silently. An app that signed in after the snapshot is not on the
  [Signed-in apps page](./deploy/remote/README.md#signed-in-apps), so only a new
  `MCP_AUTH_TOKEN` stops its JWT sooner.
- **What you ended or changed since the snapshot** comes back: apps you signed
  out, and the old `MCP_AUTH_TOKEN`, `MEMBER_SECRETS` and `DASHBOARD_PASSWORD`.
  Write the current values again with the **Force Deploy** workflow or
  `npm run lightsail:up`, then sign those apps out again.
- **A browser you signed out of the
  [dashboard](./deploy/remote/README.md#vault-cortex-dashboard) from another one,**
  such as the one on a lost laptop, can be signed in again. To end that, open the
  dashboard, press **Sign out** and choose every browser. If you changed
  `MCP_AUTH_TOKEN` or `DASHBOARD_PASSWORD` since the snapshot, writing the current
  value again ends it too.
- **Refresh tokens** are in `oauth.db`. What happens next depends on the
  snapshot:
  - Recent snapshot (Scenario B), `MCP_AUTH_TOKEN` unchanged: an app that has
    signed in or renewed since the snapshot must sign in again, and the others
    stay connected. An app in use renews about every 6 hours.
  - Snapshot from before refresh tokens were stored under their HMAC key:
    the first boot clears the raw rows and each client re-auths once — when
    its access JWT expires, within 6 hours.
  - Fresh instance with no snapshot to restore (Scenario C): `oauth.db`
    starts empty, so every client must sign in again; your vault is
    unaffected. A client may still present the `client_id` the old
    `oauth.db` issued, and its sign-in then stops at a "This sign-in can't
    continue" page until you clear its stored sign-in for this server; the
    remote guide's [Troubleshooting](./deploy/remote/README.md#troubleshooting)
    lists the steps for each client.
- **`MCP_AUTH_TOKEN`** signs access JWTs and keys the lookup of stored
  refresh tokens. The **Force Deploy** workflow or `npm run lightsail:up` writes it
  to `/opt/vault-cortex/.env`; a fresh instance doesn't have it until then. If you
  rotated it during the outage, every client signs in again, as
  [Rotating `MCP_AUTH_TOKEN`](./DEPLOY.md#rotating-mcp_auth_token) says.

## Verifying the seatbelts work

End-to-end drill. Do this once on a throwaway stage and record the RTO:

```bash
DRILL_STAGE=recovery-drill

# 1. Confirm auto-snapshot is wired up (after first 24h):
aws lightsail get-auto-snapshots \
  --resource-name "vault-cortex-${DRILL_STAGE}"

# 2. Confirm protect blocks a replace-triggering change:
#    (Temporarily change bundleId in sst.config.ts, then:)
npm run deploy -- --stage "${DRILL_STAGE}"
#    Expected: deploy fails with a protected-resource error. Revert the change.

# 3. Confirm the restore path:
#    Delete the VM via console (after unprotect, since protect:true is on).
#    Run Scenario B above.
#    Time the elapsed minutes from "create-instances-from-snapshot" to
#    "/healthz returns 200". Record here:
```

**Last drill:** _not yet performed — record RTO and date here after first run_.
