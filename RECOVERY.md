# Recovery

What to do when the Lightsail VM is lost, when you need to replace it on
purpose, and when the Pulumi passphrase is lost. Companion to `infra/index.ts`.

## What's protecting the VM

Four layers cover different failure classes:

| Layer                                 | What it does                                                                                                          | Where                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `npm run pulumi`                      | Leaves out Pulumi's commands for deleting a deployment; only `npm run remove -- <stage>` deletes one                  | `scripts/run-pulumi.ts`        |
| Resource-level `protect: true`        | Refuses any Pulumi op that would destroy/replace the Instance                                                         | `infra/index.ts` instance opts |
| Resource-level `retainOnDelete: true` | If Pulumi ever does delete the Instance (`npm run remove` once `protect` is cleared), leaves the AWS resource running | `infra/index.ts` instance opts |
| Lightsail auto-snapshot               | Daily disk image at 03:00 UTC, 7-day rolling retention                                                                | `addOn` on the Instance        |

`protect: true` also covers the SSH key pair, the static IP, the gateway, its
custom domain and both CloudWatch log groups.

The auto-snapshot is the only layer that protects against AWS-side events
(hardware failure, AZ outage) and against in-VM mistakes (fat-finger
`rm -rf`, container compromise). The IaC seatbelts only protect against
Pulumi-driven replacement and `npm run remove`.

## Snapshot policy

- **Cadence:** daily, fixed (Lightsail's auto-snapshot feature has no
  sub-daily option).
- **Retention:** 7 days rolling, automatically (Lightsail caps at 7). Deleting
  the instance deletes them too, so
  [copy one to a manual snapshot](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-keeping-automatic-snapshots.html)
  first if you need it.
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
stop if it is missing. On a machine without it, create it as in
[DEPLOY.md one-time setup](./DEPLOY.md#one-time-setup) step 2 and fill in the
values the stage already uses. Skip steps 3 and 4, which create a new stage
and a new token.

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

Restore it under a temporary name, because Lightsail can't reuse the original
name while the old instance still exists. Use the size that `bundleId` names in
`infra/index.ts`, or the next deploy refuses the instance:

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

Reconcile the Pulumi state so the next deploy uses the new instance — see
"Reconciling the Pulumi state after a restore" below.

### Scenario C — VM gone AND the auto-snapshot has aged out

Auto-snapshots expire after 7 days, and AWS deletes them with the instance.
With none left and no manual snapshot, you're rebuilding from scratch:

```bash
# Compare the state with AWS, which drops the VM that no longer exists
npm run pulumi -- refresh
# Then a normal deploy provisions a fresh VM
npm run deploy
```

Then run `ssh-keygen -R <static-ip>`, because the new VM has another host key,
and install the server with `npm run lightsail:up`. If you closed port 22 or
port 8000, follow DEPLOY.md's steps for a new VM instead:
[SSH](./DEPLOY.md#fresh-vm-bootstrap-chicken-and-egg) or
[port 8000](./DEPLOY.md#fresh-vm-bootstrap). Vault content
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
3. Create a new instance from the snapshot at the larger bundle, with the key
   pair `vault-cortex-key-<stage>`
4. Swap the static IP to the new instance
5. Open port 8000 on the new instance (Lightsail firewall rules don't
   carry over from snapshots)
6. If Tailscale is installed: reset state and re-authenticate (snapshot
   restore creates a duplicate node key)
7. Start Docker Compose and verify
8. Delete the old instance, which frees its name
9. Give the new instance the canonical name (`vault-cortex-<stage>`): snapshot
   it, restore that snapshot under the name, re-attach the static IP, and
   delete the temporary instance
10. Update `infra/index.ts` with the new `bundleId` (and `blueprintId`
    if the OS was upgraded in-place)
11. Compare the state with AWS: `npm run pulumi -- refresh`. Pulumi knows an
    instance by its name, so it takes the new instance for the old one and
    records its bundle
12. Run `npm run deploy`. It turns the daily auto-snapshot back on, which the
    new instance doesn't inherit, and must plan no other change to the
    instance

### Option B — Pulumi replace (clean provision)

Provisions a fresh instance from the `userData` bootstrap script. Simpler
but destroys all on-disk state: installed packages, Docker volumes,
`/opt/vault-cortex/.env`, SSH keys, and any ad-hoc tools (Tailscale,
Claude Code, etc.). Only use this if you don't have state worth preserving or
you're comfortable re-provisioning from scratch.

To intentionally replace (e.g. changing `bundleId`):

```bash
STAGE=<your-stage>                                # PULUMI_STACK in ~/.config/vault-cortex/.env
export AWS_REGION=<deployment-region>             # AWS_REGION from ~/.config/vault-cortex/.env; us-east-1 if unset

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

# 3. In infra/index.ts, remove `protect: true` and `retainOnDelete: true`
#    from the VaultCortexVm options, then deploy with no other change so the
#    Pulumi state drops both:
npm run deploy

# 4. Make the change in infra/index.ts (e.g. bundleId: "large_3_0")
# 5. Deploy — this is the one and only time replacement is allowed. Pulumi
#    deletes the old instance first, because the new one takes its name.
npm run deploy

# 6. Install the server on the new instance, which has another host key. On a
#    hardened stage, see the links at the end of Scenario C instead:
ssh-keygen -R <static-ip>
npm run lightsail:up

# 7. Restore `protect: true` and `retainOnDelete: true`, then deploy once more
#    so the new instance is protected:
npm run deploy
```

## Reconciling the Pulumi state after a restore

After Scenario B, AWS has a new instance with a different name, but the
Pulumi state still references the old name. Two paths depending on how much
drift you're willing to keep:

**Path 1 — Rename the restored instance back to the canonical name.**
Lightsail can't rename in place, so this means a second snapshot of the
restored VM, then a fresh restore under the canonical name with the same size
and key pair, then a StaticIp re-attach. Delete the temporary instance, which
AWS bills until then. Finish with `npm run pulumi -- refresh` and
`npm run deploy`, so that the Pulumi state matches reality again. Costs
another ~5 minutes and a brief downtime window.

**Path 2 — Adopt the restored instance into state.**

1. `npm run pulumi -- refresh` drops the lost instance from the state.
2. In `infra/index.ts`, set the `name` of `VaultCortexVm` to the restored
   name, for this stage only, and commit it.
3. `npm run pulumi -- import aws:lightsail/instance:Instance VaultCortexVm <restored-name>`
   adopts the instance. Ignore the code it prints.
4. `npm run deploy` restores its ports, auto-snapshot and protection.

For a personal single-stage setup, Path 1 is usually cleanest. For
production-style multi-stage, Path 2 is faster and avoids the second
downtime.

## Auth implications after any restore

- **Existing JWTs (6h)** keep working until expiry — `/mcp` validation
  is stateless HMAC signature checking. Clients hold these silently.
- **Refresh tokens** are in `oauth.db`. What happens next depends on the
  snapshot:
  - Recent snapshot (Scenario B), `MCP_AUTH_TOKEN` unchanged: refresh tokens
    carry over and clients silently get new JWTs on their next refresh.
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
  refresh tokens. It's in `~/.config/vault-cortex/.env` and the GitHub repo
  secrets, and `npm run lightsail:up` or a CI deploy writes it to
  `/opt/vault-cortex/.env` on a new VM. If you also rotated it during the
  outage, the rotation rules apply on top of the restore:
  - Existing access JWTs are rejected on their next request — their
    signatures were made with the old secret. Without a rotation they stay
    valid until they expire.
  - Stored refresh tokens can no longer be found.
  - You approve each client again on the consent page the next time it
    connects.

## When the Pulumi passphrase is lost

`PULUMI_CONFIG_PASSPHRASE` encrypts only the secrets in the Pulumi state, and
each of them is also one of your deploy settings. So a stage can take a new
passphrase without a change to the VM. No other deploy may run meanwhile.

```bash
STAGE=<your-stage>                                # PULUMI_STACK in ~/.config/vault-cortex/.env

# 1. Print a new passphrase, and set PULUMI_CONFIG_PASSPHRASE to it in
#    ~/.config/vault-cortex/.env before you go on:
openssl rand -base64 32

# 2. Export the state, and drop the encrypted values that nothing can read now:
npm run pulumi -- stack export --file ~/state.json
jq 'del(.deployment.secrets_providers)
  | walk(if type == "object" and has("ciphertext") then "lost" else . end)' \
  ~/state.json > ~/state-without-secrets.json

# 3. Replace the stage's record with one under the new passphrase. --force
#    removes only the record: every AWS resource stays.
npm run pulumi -- stack rm "${STAGE}" --force
npm run pulumi -- stack init "${STAGE}"
npm run pulumi -- stack import --file ~/state-without-secrets.json

# 4. Deploy, which writes the secrets from your settings again:
npm run deploy
```

Keep `~/state.json` until that deploy has finished, then delete both files. For
CI deploys, set the `PULUMI_CONFIG_PASSPHRASE` repo secret to the new value.

## Verifying the seatbelts work

End-to-end drill. Do this once on a throwaway stage and record the RTO:

```bash
export PULUMI_STACK=recovery-drill
export AWS_REGION=<deployment-region>             # AWS_REGION from ~/.config/vault-cortex/.env; us-east-1 if unset

# 0. Create the stage:
npm run pulumi -- stack init "${PULUMI_STACK}" && npm run deploy

# 1. Confirm auto-snapshot is wired up (after first 24h):
aws lightsail get-auto-snapshots \
  --resource-name "vault-cortex-${PULUMI_STACK}"

# 2. Confirm protect blocks a replace-triggering change:
#    (Temporarily change bundleId in infra/index.ts, then:)
npm run deploy
#    Expected: deploy fails with a protected-resource error. Revert the change.

# 3. Confirm the restore path:
#    Copy the newest auto-snapshot to a manual one, because deleting the VM
#    deletes its auto-snapshots. Then delete the VM in the AWS console, which
#    Pulumi's `protect` doesn't cover.
#    Run Scenario B above with `--instance-snapshot-name` in place of
#    `--source-instance-name` and `--restore-date`.
#    Time the elapsed minutes from "create-instances-from-snapshot" until the
#    VM answers over SSH. Record here:

# 4. Delete the stage (DEPLOY.md, Tearing down), then:
unset PULUMI_STACK
```

**Last drill:** _not yet performed — record RTO and date here after first run_.
