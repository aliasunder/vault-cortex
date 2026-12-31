# Multi-stage, two-target build for vault-cortex.
#
#   --target local  (DEFAULT) — tini + MCP server only. Published as
#                   ghcr.io/aliasunder/vault-cortex:latest / :vX.Y.Z.
#   --target remote — s6-overlay supervising obsidian-sync (obsidian-headless
#                   CLI) + the MCP server in one container. Published as
#                   ghcr.io/aliasunder/vault-cortex:remote / :vX.Y.Z-remote.
#
# GOTCHA: better-sqlite3 and onnxruntime-node prebuilds are arch+libc
# specific. Always `npm ci` inside Debian — never copy node_modules
# across libc boundaries.
# GOTCHA: the base must satisfy the prebuilds' glibc floor. better-sqlite3
# v13 bundles its prebuilds in the tarball, and the linux-arm64 one needs
# glibc >= 2.38 — hence trixie (glibc 2.41), not bookworm (2.36), which
# shipped arm64 images that crash-looped at startup. `npm rebuild` is NOT
# a safety net: it exits 0 with nothing built when the tarball holds a
# prebuild for the platform, and v13 tarballs no longer produce a working
# binding from source. The deps stage instead EXECUTES both bindings —
# release builds run linux/amd64 and linux/arm64, so a glibc or arch
# mismatch fails the build on that arch instead of shipping broken.
# GOTCHA: onnxruntime-node (bundled by @huggingface/transformers) needs
# glibc — Alpine's musl has no compatible build. This is why the image
# uses Debian slim instead of Alpine (and why the remote target installs
# obsidian-headless via npm ci instead of building FROM the Alpine
# obsidian-headless-sync-docker image).

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts
# Execute the native bindings on the target arch (arm64 runs under QEMU in
# CI buildx). This is the per-architecture release gate: a prebuild whose
# glibc floor the base image can't satisfy fails HERE, at build time, on
# the affected arch — not at container startup on a user's machine.
RUN node -e "const Database = require('better-sqlite3'); new Database(':memory:').exec('select 1'); require('onnxruntime-node'); console.log('native bindings verified')"

# This stage runs on the build machine's own architecture, because the image
# takes only compiled JavaScript from it. Under QEMU, the arm64 npm ci is slow
# and can crash with an illegal instruction.
FROM --platform=$BUILDPLATFORM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
WORKDIR /app
RUN apt-get update -qq && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
# Without the env var, onnxruntime-node's postinstall downloads CUDA binaries on linux/x64.
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci
COPY tsconfig.json sst-env.d.ts ./
COPY src/ ./src/
# Server compile only — cli/ is npm-distributed and never copied into the image.
RUN npm run build:server

# ---------------------------------------------------------------------------
# base: everything shared by the local and remote targets.
# No USER/ENTRYPOINT/CMD here — each target sets its own. npm/npx/corepack
# removal also lives in the targets: local removes them wholesale; remote
# uses npm ci for the lockfile-pinned obsidian-headless install, then
# removes npm the same way.
# ---------------------------------------------------------------------------
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /app
# tini: PID 1 that forwards SIGTERM so SQLite WAL closes cleanly (local
# target; the remote target's s6 /init takes over PID 1 duties there).
# libstdc++6 is pre-installed on Debian slim — no extra install needed.
# node:26-trixie-slim ships a `node` user at UID 1000 — the local target runs
# as it; the remote target replaces it with `obsidian` at the same UID/GID.
# apt-get upgrade: applies Debian security fixes at build time, covering
# the window between a Debian security release and the next upstream
# node:26-trixie-slim rebuild + digest-pin refresh. APT_UPGRADE_DATE busts the
# Docker layer cache on every release build, and daily in the other CI
# builds, so security patches stay current even when the Dockerfile hasn't
# changed.
ARG APT_UPGRADE_DATE
RUN apt-get update -qq && apt-get upgrade -y && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/*
# VAULT_PATH and INDEX_DB_PATH are deliberately NOT set here: the remote
# target's init-derive-env supplies them at boot (defaults, or paths under
# STORAGE_ROOT in single-volume mode) and can only tell "unset" from
# "user-provided" if the image doesn't bake values in. The local target has
# no init chain and sets them itself below.
ENV NODE_ENV=production PORT=8000 HOST=0.0.0.0
# OCI image metadata. The ownership marker must match `name` in server.json
# (mcp-publisher reads it off the manifest). title/description/source/licenses
# show via `docker inspect` and on the GHCR package page; for the multi-arch
# manifest list GHCR takes the displayed description from the *index* annotation
# set in deploy.yml — keep that description and the one here in sync.
LABEL io.modelcontextprotocol.server.name="io.github.aliasunder/vault-cortex" \
      org.opencontainers.image.title="vault-cortex" \
      org.opencontainers.image.description="Standalone MCP server for Obsidian vaults — hybrid search, notes & files, memory, tasks, OAuth 2.1" \
      org.opencontainers.image.source="https://github.com/aliasunder/vault-cortex" \
      org.opencontainers.image.licenses="MIT"
# Root owns the program so the server's user cannot rewrite it.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY package.json ./
# The bits are removed after the copies, so that a dependency cannot bring a
# setuid program owned by root into the image.
RUN mkdir -p /data && chown node:node /data \
    && find / -xdev -type f -perm /6000 -exec chmod a-s {} +
EXPOSE 8000

# ---------------------------------------------------------------------------
# remote: s6-overlay supervises obsidian-sync + vault-mcp in one container.
# Absorbed from aliasunder/obsidian-headless-sync-docker (rootfs/, including
# the interactive token helper, since rewritten as get-sync-token), adapted from Alpine to Debian.
# ---------------------------------------------------------------------------
FROM base AS remote

ARG S6_OVERLAY_VERSION=3.2.2.0
# Digest-pinned per arch (same posture as the digest-pinned base image):
# release assets on GitHub are mutable like tags, so verifying against a
# .sha256 file from the same origin would only prove transfer integrity.
# When bumping S6_OVERLAY_VERSION, refresh these from the new release's
# .sha256 assets.
ARG S6_NOARCH_SHA256=85848f6baab49fb7832a5557644c73c066899ed458dd1601035cf18e7c759f26
ARG S6_X86_64_SHA256=5a09e2f1878dc5f7f0211dd7bafed3eee1afe4f813e872fff2ab1957f266c7c0
ARG S6_AARCH64_SHA256=50a5d4919e688fafc95ce9cf0055a46f74847517bcf08174bac811de234ec7d2
ARG TARGETARCH

# Install s6-overlay (static binaries — work on glibc and musl alike).
# wget/xz-utils are build-time only and purged after extraction;
# ca-certificates stays (wget needs it here, and keeping it is harmless).
RUN apt-get update -qq && apt-get install -y --no-install-recommends wget ca-certificates xz-utils \
    && S6_ARCH="$(case "${TARGETARCH}" in \
         amd64) echo x86_64;; \
         arm64) echo aarch64;; \
         *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1;; \
       esac)" \
    && S6_ARCH_SHA256="$(case "${TARGETARCH}" in \
         amd64) echo "${S6_X86_64_SHA256}";; \
         arm64) echo "${S6_AARCH64_SHA256}";; \
       esac)" \
    && S6_BASE="https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}" \
    && wget -qO /tmp/s6-overlay-noarch.tar.xz "${S6_BASE}/s6-overlay-noarch.tar.xz" \
    && wget -qO /tmp/s6-overlay-${S6_ARCH}.tar.xz "${S6_BASE}/s6-overlay-${S6_ARCH}.tar.xz" \
    && cd /tmp \
    && echo "${S6_NOARCH_SHA256}  s6-overlay-noarch.tar.xz" | sha256sum -c \
    && echo "${S6_ARCH_SHA256}  s6-overlay-${S6_ARCH}.tar.xz" | sha256sum -c \
    && tar -C / -Jxpf s6-overlay-noarch.tar.xz \
    && tar -C / -Jxpf s6-overlay-${S6_ARCH}.tar.xz \
    && rm -f /tmp/s6-overlay-*.tar.xz \
    && apt-get purge -y wget xz-utils && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# Install the obsidian-headless CLI (`ob`) from a lockfile that carries
# sha512 integrity hashes — supply-chain tamper detection at the registry
# layer. npm ci verifies every tarball against the lockfile checksum; a
# mismatch aborts the build.
# obsidian-headless is proprietary ("license": "UNLICENSED", © Dynalist
# Inc. / Obsidian), installed from public npm — the repo's MIT license does
# not cover it. See the README license section.
COPY obsidian-headless/package.json obsidian-headless/package-lock.json /opt/obsidian-headless/
RUN npm ci --prefix /opt/obsidian-headless --omit=dev \
    && find /opt/obsidian-headless -type f -perm /6000 -exec chmod a-s {} + \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
       /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV PATH="/opt/obsidian-headless/node_modules/.bin:$PATH"

# Replace the `node` user with `obsidian` at the same UID/GID (1000:1000) —
# the PUID/PGID default, and the same numeric owner as the local target's
# `node` user, so file ownership on existing volumes stays valid across
# targets and upgrades. usermod/groupmod
# (used by init-setup-user for runtime PUID/PGID remapping) ship in Debian's
# essential passwd package. /data belongs to UID 1000 in base —
# numeric ownership carries over to obsidian.
RUN userdel -r node \
    && groupadd -g 1000 obsidian \
    && useradd -u 1000 -g obsidian -d /home/obsidian -s /bin/sh -m obsidian \
    && mkdir -p /vault /home/obsidian/.config \
    && chown -R obsidian:obsidian /vault /home/obsidian

# s6 service definitions (init chain + svc-obsidian-sync + svc-vault-mcp)
# and the interactive get-sync-token helper (rootfs/usr/local/bin/get-sync-token).
COPY rootfs/ /
RUN chmod +x /usr/local/bin/get-sync-token \
    && chmod +x /etc/s6-overlay/scripts/* \
    && chmod +x /etc/s6-overlay/s6-rc.d/svc-obsidian-sync/run \
       /etc/s6-overlay/s6-rc.d/svc-vault-mcp/run \
       /etc/s6-overlay/s6-rc.d/svc-vault-mcp/finish

LABEL org.opencontainers.image.description="Standalone MCP server for Obsidian vaults with bundled Obsidian Sync — hybrid search, notes & files, memory, tasks, OAuth 2.1"

# Health reflects the MCP server only. obsidian-sync is supervised by s6 —
# tying container health to a sync crash-loop (e.g. a bad auth token) would
# invite restarts that can't fix the cause. start-period covers the init
# chain including the first vault sync, which runs to completion before the
# server boots whenever it succeeds.
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT||8000}/healthz`).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Stop the container if any init oneshot fails (bad token, failed login) —
# the restart policy owns retry.
ENV S6_BEHAVIOUR_IF_STAGE2_FAILS=2 HOME=/home/obsidian OBSIDIAN_SYNC=true
VOLUME ["/vault", "/data", "/home/obsidian/.config"]
ENTRYPOINT ["/init"]

# ---------------------------------------------------------------------------
# local: the MCP server alone — no Obsidian Sync, no s6. LAST stage on
# purpose: `docker build .` with no --target must produce this target
# (`:latest` semantics). Keep it last.
# ---------------------------------------------------------------------------
FROM base AS local
# Docker gives a new, empty volume the owner of the image's folder at that path,
# so /vault has to exist here for the `node` user to write to such a volume.
# NEVER declare /vault as a VOLUME in this stage. When the user mounts nothing,
# Docker would mount an unnamed volume, the server would take it for the user's
# mount, and the next `docker run` would start without its notes.
RUN mkdir -p /vault && chown node:node /vault
# IMAGE_VAULT_FOLDER names the folder created above. The server refuses to start
# on it while nothing is mounted at or below it, because its notes would be lost
# with the container (src/vault-mcp/vault-operations/image-vault-folder.ts). An
# image built from this one can carry its own vault. The server uses that vault:
#   - with a new volume at /vault, which Docker fills with that vault
#   - without a mount, when the image sets IMAGE_VAULT_FOLDER to an empty value;
#     changes to the notes are then lost with the container
ENV VAULT_PATH=/vault IMAGE_VAULT_FOLDER=/vault INDEX_DB_PATH=/data/index.db
# The runtime is `node dist/...` only — npm, npx, corepack, and yarn are
# never invoked in this image. Removing them drops their bundled
# dependencies' CVE surface and shrinks the attack surface.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/src/vault-mcp/server.js"]
