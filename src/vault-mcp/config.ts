/** Reads and checks the server's settings:
 *  - loadConfig: the settings the rest of the server reads, validated and typed once.
 *  - loadSignInSecrets: the secrets people sign in with.
 *  - parsePublicUrl: PUBLIC_URL, which the entry points, server.ts and setup-server.ts,
 *    read themselves with their other connection settings. */

import { z } from "zod"
import envVar from "env-var"
import { DateTime } from "luxon"
import { formatObsidianDate } from "./obsidian-markdown/moment-format.js"
import {
  toForwardSlashes,
  toCanonicalVaultPath,
  toPlainSpaces,
} from "./obsidian-markdown/vault-paths.js"
import { logger } from "../logger.js"
import { removeTypedTokenWhitespace } from "../auth.js"
import { isLoopbackHostname } from "../utils/is-loopback-hostname.js"
import { stripTrailingSlashes } from "../utils/strip-trailing-slashes.js"
import { urlHasCredentials } from "../utils/url-has-credentials.js"
import { isToolName } from "./mcp-core/tool-registry.js"
import type { ToolName } from "./mcp-core/tool-registry.js"
import { DEFAULT_EMBEDDER_SETTINGS } from "./search/embedder.js"
import type { EmbedderSettings } from "./search/embedder.js"
import type { ModelSource } from "./search/model-loader.js"
import { DEFAULT_RERANKER_SETTINGS, RERANKER_DTYPES } from "./search/reranker.js"
import type { RerankerSettings } from "./search/reranker.js"
import type { HostingPlatform } from "./setup/pages/setup-page.js"

// ── Validation ─────────────────────────────────────────────────

/** Validates a trimmed vault folder name and returns it in the spelling the
 *  protected-folder check compares note paths against, so `./About Me`
 *  protects `About Me`:
 *  - An empty, blank or absolute name, or one with a `..` segment, is refused.
 *  - `\` reads as `/`, as Obsidian reads it.
 *  - Trailing slashes drop, and `./`, `//` and `/./` collapse.
 *  - No-break spaces become plain spaces, so a name pasted from formatted
 *    text names the folder Obsidian created. */
const vaultFolderName = z
  .string()
  .min(1, "folder name cannot be empty")
  // The backslash turns into a separator before the refusals run, so "\etc"
  // is refused as absolute rather than kept as a folder named "\etc".
  .transform((value) => stripTrailingSlashes(toForwardSlashes(value)))
  .pipe(
    z
      .string()
      .refine((value) => value.length > 0, "folder name cannot be blank")
      .refine((value) => !value.split("/").includes(".."), "path traversal (..) not allowed")
      .refine((value) => !value.startsWith("/"), "absolute paths not allowed"),
  )
  // Collapsing runs after the refusals, so "a/../b" is refused for its ".."
  // instead of collapsing to "b" first.
  .transform((folder) => toPlainSpaces(toCanonicalVaultPath(folder)))

/** Matches a value made only of forward or back slashes, which Obsidian reads
 *  as the vault root. */
const VAULT_ROOT_FOLDER_RE = /^[\\/]+$/

/** Parses DAILY_NOTES_FOLDER. A value made only of slashes or backslashes
 *  (Obsidian saves the vault root as "/") and one that collapses to "." (such
 *  as "./") load as "", as the daily-notes.json reader reads them; anything
 *  else must be a vault folder name. */
const parseDailyNotesFolder = (folder: string): string => {
  if (VAULT_ROOT_FOLDER_RE.test(folder)) return ""

  const folderName = vaultFolderName.parse(folder)
  return folderName === "." ? "" : folderName
}

/** Splits a comma-separated env value into its entries.
 *  Trims each entry; empty entries (from trailing commas) are filtered out. */
const splitCommaSeparatedValues = (raw: string): string[] => {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/** Parses a comma-separated env value as vault folder names, rejecting
 *  absolute paths and path traversal. */
const parseVaultFolderList = (raw: string): string[] => {
  return splitCommaSeparatedValues(raw).map((folder) => vaultFolderName.parse(folder))
}

/** Validates a DAILY_NOTES_FORMAT value by probe-rendering a fixed date.
 *  Structural checks only — structurally unsafe results (traversal,
 *  leading/trailing slashes, empty) are rejected. Returns the format unchanged. */
const validateDailyNotesFormat = (momentFormat: string): string => {
  const renderedProbe = formatObsidianDate({
    dateTime: DateTime.fromISO("2026-01-31"),
    momentFormat,
  })

  if (!renderedProbe.trim()) {
    throw new Error(`env-var: "DAILY_NOTES_FORMAT" renders to an empty filename`)
  }
  if (renderedProbe.includes("..")) {
    throw new Error(`env-var: "DAILY_NOTES_FORMAT" must not contain path traversal (..)`)
  }
  if (renderedProbe.startsWith("/")) {
    throw new Error(`env-var: "DAILY_NOTES_FORMAT" must not start with a path separator`)
  }
  if (renderedProbe.endsWith("/")) {
    throw new Error(`env-var: "DAILY_NOTES_FORMAT" must not end with a path separator`)
  }

  return momentFormat
}

/** Refuses a 0 that env-var's asIntPositive admits, for a setting where 0 would fail every use
 *  after startup. */
const requireNonZero = (name: string, value: number): number => {
  if (value === 0) {
    throw new Error(`env-var: "${name}" must be greater than 0`)
  }
  return value
}

/** Reads a setting with its surrounding whitespace trimmed, so a blank or whitespace-only value
 *  counts as unset: a compose file can pass it through as ${NAME:-} and a default or the unset
 *  case still applies. */
const readBlankAsUnset = (env: Record<string, string | undefined>, name: string) => {
  return envVar.from({ [name]: env[name]?.trim() || undefined }).get(name)
}

/** Matches a Hugging Face model id, `owner/name`, alone or followed by `@` and a commit.
 *  - Neither part of the id can start with a dot, so the id, which names a folder in the model
 *    cache, can't lead out of it.
 *  - The commit is a full hash. Downloaded weights are never checked again, so a branch or a
 *    tag, which can move, would not fix the model's version. */
const HUGGING_FACE_MODEL_RE = /^(?<model>\w[\w.-]*\/\w[\w.-]*)(?:@(?<commit>[0-9a-f]{40}))?$/

/** Reads a setting that names a Hugging Face model. A blank setting means `defaultModel` with no
 *  `commit`, and that model then downloads from its pinned commit (search-models.ts). */
const parseModelSource = (
  env: Record<string, string | undefined>,
  { name, defaultModel }: { name: string; defaultModel: string },
): ModelSource => {
  const setting = readBlankAsUnset(env, name).default(defaultModel).asString()
  const { model, commit } = HUGGING_FACE_MODEL_RE.exec(setting)?.groups ?? {}

  if (!model) {
    throw new Error(
      `env-var: "${name}" must be a Hugging Face model id in the form owner/name, or owner/name@commit with the full 40-character commit hash, got "${setting}"`,
    )
  }
  return { model, commit }
}

/** Parses the four EMBEDDING_* settings that choose the model.
 *  - A blank value is the default model's, so a compose file can pass each one through without
 *    repeating its default. An install with another model sets that model's dimensions and
 *    prefixes too.
 *  - Prefixes are trimmed because launchers disagree on whether a trailing space survives; the
 *    embedder adds the space. */
const parseEmbedderSettings = (env: Record<string, string | undefined>): EmbedderSettings => {
  const modelSource = parseModelSource(env, {
    name: "EMBEDDING_MODEL",
    defaultModel: DEFAULT_EMBEDDER_SETTINGS.model,
  })
  const dimensions = requireNonZero(
    "EMBEDDING_DIMENSIONS",
    readBlankAsUnset(env, "EMBEDDING_DIMENSIONS")
      .default(DEFAULT_EMBEDDER_SETTINGS.dimensions)
      .asIntPositive(),
  )

  return {
    ...modelSource,
    dimensions,
    queryPrefix: readBlankAsUnset(env, "EMBEDDING_QUERY_PREFIX")
      .default(DEFAULT_EMBEDDER_SETTINGS.queryPrefix)
      .asString(),
    passagePrefix: readBlankAsUnset(env, "EMBEDDING_PASSAGE_PREFIX")
      .default(DEFAULT_EMBEDDER_SETTINGS.passagePrefix)
      .asString(),
  }
}

/** The smallest size limit for version history. An empty history.db takes 48 KiB,
 *  so a value meant in megabytes, such as 500, would keep only the last change,
 *  and nobody would notice before a version is needed. */
const MIN_VERSION_HISTORY_BYTES = 1024 * 1024

/** Parses the three VERSION_HISTORY_* settings. A blank setting means the
 *  default. */
const parseVersionHistorySettings = (
  env: Record<string, string | undefined>,
): Pick<
  VaultConfig,
  "versionHistoryEnabled" | "versionHistoryRetentionDays" | "versionHistoryMaxBytes"
> => {
  const versionHistoryEnabled = readBlankAsUnset(env, "VERSION_HISTORY_ENABLED")
    .default("true")
    .asBool()
  const versionHistoryRetentionDays = requireNonZero(
    "VERSION_HISTORY_RETENTION_DAYS",
    readBlankAsUnset(env, "VERSION_HISTORY_RETENTION_DAYS").default("30").asIntPositive(),
  )

  // 500 MiB is a tenth of the 5 GB disk the one-click hosts give the server, and
  // holds more than three months of the heaviest use that was measured, about
  // 140 MB a month.
  const versionHistoryMaxBytes = readBlankAsUnset(env, "VERSION_HISTORY_MAX_BYTES")
    .default("524288000")
    .asIntPositive()

  if (versionHistoryMaxBytes < MIN_VERSION_HISTORY_BYTES) {
    throw new Error(
      `env-var: "VERSION_HISTORY_MAX_BYTES" is in bytes and must be at least ${MIN_VERSION_HISTORY_BYTES} (1 MiB)`,
    )
  }
  return { versionHistoryEnabled, versionHistoryRetentionDays, versionHistoryMaxBytes }
}

/** Parses RERANKER_MODEL and RERANKER_DTYPE. A blank setting means the default value, so a compose
 *  file can pass both settings through without repeating the default values. */
const parseRerankerSettings = (env: Record<string, string | undefined>): RerankerSettings => {
  return {
    ...parseModelSource(env, {
      name: "RERANKER_MODEL",
      defaultModel: DEFAULT_RERANKER_SETTINGS.model,
    }),
    dtype: readBlankAsUnset(env, "RERANKER_DTYPE")
      .default(DEFAULT_RERANKER_SETTINGS.dtype)
      .asEnum(RERANKER_DTYPES),
  }
}

/** The directions Obsidian Sync can run in, spelled as the Sync client's `--mode` takes them. */
const SYNC_MODES = ["bidirectional", "pull-only", "mirror-remote"] as const

type SyncMode = (typeof SYNC_MODES)[number]

/** Reads SYNC_MODE, the direction init-setup-vault runs the Sync client in. That script stops the
 *  boot when the mode fails to apply, so the client never runs in another one. An empty value is
 *  two-way there too. */
const readSyncMode = (env: Record<string, string | undefined>): SyncMode => {
  return readBlankAsUnset(env, "SYNC_MODE").default("bidirectional").asEnum(SYNC_MODES)
}

/** True when the Sync client never uploads. Obsidian Sync then holds no copy of what an agent
 *  writes, and a newer version from another device replaces it with no conflict copy. */
const isOneWaySync = (syncMode: SyncMode | undefined): boolean => {
  switch (syncMode) {
    case "pull-only":
    case "mirror-remote":
      return true
    case "bidirectional":
    case undefined:
      return false
  }
}

// 32 hex characters carry 128 bits, past guessing. Every documented install
// path generates 256 random bits: 64 hex characters, or 44 in base64. Length
// stands in for randomness, which the server cannot measure.
export const MIN_UNGUESSABLE_TOKEN_LENGTH = 32

/** Whether a token or a password is short enough to guess. */
export const isGuessableToken = (token: string): boolean => {
  return token.length < MIN_UNGUESSABLE_TOKEN_LENGTH
}

/** What starts a container outside a hosting platform. Each one names itself in
 *  INSTALL_METHOD: the reference deployment's compose file, the CLI, and the compose
 *  files in deploy/. */
const SELF_HOSTED_INSTALL_METHODS = ["aws", "cli", "compose"] as const

export type InstallMethod = HostingPlatform | (typeof SELF_HOSTED_INSTALL_METHODS)[number]

/** How the server was installed, which decides the steps its pages give for changing
 *  a setting. Undefined when nothing says so: a `docker run` command, or a compose
 *  file or CLI from before INSTALL_METHOD. */
const readInstallMethod = (env: Record<string, string | undefined>): InstallMethod | undefined => {
  // Each hosting platform sets one of these variables on its services. The order matches
  // the PUBLIC_URL derivation in rootfs/etc/s6-overlay/scripts/print-derived-env, so a
  // page never names a different platform than the one the URL came from.
  if (env.RENDER_EXTERNAL_URL?.trim()) return "render"
  if (env.RAILWAY_PUBLIC_DOMAIN?.trim()) return "railway"

  // An unknown value counts as unset, so a newer CLI can start an older server.
  return SELF_HOSTED_INSTALL_METHODS.find((method) => method === env.INSTALL_METHOD)
}

/** One member's entry in MEMBER_SECRETS: the label the server records for
 *  their sign-ins, and the secret that approves their consent. */
export type MemberSecret = Readonly<{ name: string; secret: string }>

const MEMBER_SECRETS_ERROR_PREFIX = 'env-var: "MEMBER_SECRETS"'

/** Matches a control or format character (zero-width, bidi) or a line or
 *  paragraph separator. The class also covers the zero-width joiners U+200C
 *  and U+200D that some scripts and emoji use. A name holding one is refused
 *  at boot with a clear message, because two names that render the same
 *  would read as one person in the logs. */
const INVISIBLE_CHARACTER_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/** Parses one `name:secret` entry, split at its first colon so a secret may
 *  hold colons. Neither part can hold a comma, because parseMemberSecrets
 *  splits the setting at commas first. `position` counts from 1 and names the entry in a refusal,
 *  which never quotes a secret. */
const parseMemberSecretEntry = (entry: string, position: number): MemberSecret => {
  const separatorIndex = entry.indexOf(":")

  if (separatorIndex === -1) {
    throw new Error(
      `${MEMBER_SECRETS_ERROR_PREFIX} entry ${position} must be in the form name:secret`,
    )
  }

  const name = entry.slice(0, separatorIndex).trim()
  const secret = entry.slice(separatorIndex + 1).trim()

  if (!name) {
    throw new Error(`${MEMBER_SECRETS_ERROR_PREFIX} entry ${position} has an empty name`)
  }
  if (INVISIBLE_CHARACTER_RE.test(name)) {
    throw new Error(
      `${MEMBER_SECRETS_ERROR_PREFIX} entry ${position} has an invisible character in its name`,
    )
  }
  if (!secret) {
    throw new Error(`${MEMBER_SECRETS_ERROR_PREFIX} entry ${position} has an empty secret`)
  }
  if (removeTypedTokenWhitespace(secret) !== secret) {
    throw new Error(
      `${MEMBER_SECRETS_ERROR_PREFIX} entry ${position} has whitespace in its secret, which the consent page removes from a typed token`,
    )
  }
  if (isGuessableToken(secret)) {
    throw new Error(
      `${MEMBER_SECRETS_ERROR_PREFIX} entry ${position} has a secret shorter than ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters`,
    )
  }
  return { name, secret }
}

/**
 * Parses MEMBER_SECRETS, comma-separated `name:secret` entries. An unset or
 * blank value is an empty list. Besides each entry's own checks, it refuses:
 * - a name listed twice, since the name is the identity a sign-in records;
 * - a secret equal to another entry's, or to `authToken` once its whitespace
 *   is removed as the consent page removes it from a typed token, which would
 *   give one secret two identities;
 * - any entry while `authToken` is shorter than MIN_UNGUESSABLE_TOKEN_LENGTH.
 *   Each member holds access tokens signed with `authToken`, and a short
 *   `authToken` could be guessed offline from any of them.
 */
export const parseMemberSecrets = ({
  memberSecretsSetting,
  authToken,
}: {
  memberSecretsSetting: string | undefined
  authToken: string
}): ReadonlyArray<MemberSecret> => {
  if (!memberSecretsSetting) return []

  const entries = splitCommaSeparatedValues(memberSecretsSetting)
  const memberSecrets = entries.map((entry, index) => {
    return parseMemberSecretEntry(entry, index + 1)
  })

  const authTokenTooShortForMembers = memberSecrets.length > 0 && isGuessableToken(authToken)

  if (authTokenTooShortForMembers) {
    throw new Error(
      `${MEMBER_SECRETS_ERROR_PREFIX} needs an MCP_AUTH_TOKEN of at least ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters`,
    )
  }

  for (const [index, memberSecret] of memberSecrets.entries()) {
    const { name, secret } = memberSecret
    const earlierMemberSecrets = memberSecrets.slice(0, index)
    const earlierMemberWithSameSecret = earlierMemberSecrets.find(
      (earlier) => earlier.secret === secret,
    )

    if (secret === removeTypedTokenWhitespace(authToken)) {
      throw new Error(
        `${MEMBER_SECRETS_ERROR_PREFIX} entry "${name}" has the same secret as MCP_AUTH_TOKEN`,
      )
    }
    if (earlierMemberSecrets.some((earlier) => earlier.name === name)) {
      throw new Error(`${MEMBER_SECRETS_ERROR_PREFIX} lists the name "${name}" twice`)
    }
    if (earlierMemberWithSameSecret) {
      throw new Error(
        `${MEMBER_SECRETS_ERROR_PREFIX} entries "${earlierMemberWithSameSecret.name}" and "${name}" have the same secret`,
      )
    }
  }
  return memberSecrets
}

const DASHBOARD_PASSWORD_ERROR_PREFIX = 'env-var: "DASHBOARD_PASSWORD"'

/**
 * Parses DASHBOARD_PASSWORD, which opens the owner's dashboard in place of `authToken`.
 * An unset or blank value is undefined. No refusal shows the value. Refused are:
 * - whitespace inside it, which the sign-in page removes from a typed password;
 * - fewer than MIN_UNGUESSABLE_TOKEN_LENGTH characters, so that the limit on wrong
 *   passwords never has to keep the owner out with a right one;
 * - `authToken` or a member's secret, which an app or another person holds.
 */
export const parseDashboardPassword = ({
  dashboardPasswordSetting,
  authToken,
  memberSecrets,
}: {
  dashboardPasswordSetting: string | undefined
  authToken: string
  memberSecrets: ReadonlyArray<MemberSecret>
}): string | undefined => {
  const password = dashboardPasswordSetting?.trim()

  if (!password) return undefined
  if (removeTypedTokenWhitespace(password) !== password) {
    throw new Error(
      `${DASHBOARD_PASSWORD_ERROR_PREFIX} has whitespace in it, which the sign-in page removes from a typed password`,
    )
  }
  if (isGuessableToken(password)) {
    throw new Error(
      `${DASHBOARD_PASSWORD_ERROR_PREFIX} is shorter than ${MIN_UNGUESSABLE_TOKEN_LENGTH} characters. Docker Compose can leave out part of a value that holds a $ sign.`,
    )
  }
  if (password === removeTypedTokenWhitespace(authToken)) {
    throw new Error(`${DASHBOARD_PASSWORD_ERROR_PREFIX} is the same as MCP_AUTH_TOKEN`)
  }
  if (memberSecrets.some(({ secret }) => secret === password)) {
    throw new Error(`${DASHBOARD_PASSWORD_ERROR_PREFIX} is the same as a secret in MEMBER_SECRETS`)
  }
  return password
}

/** The secrets people sign in with. They are not in VaultConfig, which every tool group
 *  receives. */
export type SignInSecrets = {
  authToken: string
  memberSecrets: ReadonlyArray<MemberSecret>
  dashboardPassword: string | undefined
}

/** Reads the sign-in secrets, each checked against those before it. Setup mode reads them
 *  here too, so it refuses a value that the full server would refuse, before the user types
 *  an Obsidian password. */
export const loadSignInSecrets = (
  env: Record<string, string | undefined> = process.env,
): SignInSecrets => {
  const settings = envVar.from(env)
  // Trimmed, so that a stray space or newline around MCP_AUTH_TOKEN in .env can't silently
  // break every sign-in. No working token has one.
  const authToken = settings.get("MCP_AUTH_TOKEN").required().asString().trim()
  const memberSecrets = parseMemberSecrets({
    memberSecretsSetting: settings.get("MEMBER_SECRETS").asString(),
    authToken,
  })
  const dashboardPassword = parseDashboardPassword({
    dashboardPasswordSetting: settings.get("DASHBOARD_PASSWORD").asString(),
    authToken,
    memberSecrets,
  })
  return { authToken, memberSecrets, dashboardPassword }
}

/** Parses PUBLIC_URL, the address clients sign in through and every token and
 *  discovery document names. Clients that send MCP_AUTH_TOKEN can use any
 *  address that reaches the server.
 *  - It must be a bare origin, because the server adds the paths, and https
 *    unless its host is localhost.
 *  - The CLI refuses the same values before it starts a container
 *    (validatePublicUrl in cli/src/rules/env-values.ts). */
export const parsePublicUrl = (publicUrl: string): URL => {
  // trim() also drops a pasted non-breaking space, which would make the URL
  // parser refuse the address.
  const serverUrl = URL.parse(publicUrl.trim())

  if (!serverUrl || (serverUrl.protocol !== "http:" && serverUrl.protocol !== "https:")) {
    throw new Error(
      "PUBLIC_URL must be an http:// or https:// URL (e.g. https://vault.example.com)",
    )
  }

  // A sign-in over plain http would cross the network unencrypted, so clients
  // accept http only for a server on their own machine.
  if (serverUrl.protocol === "http:" && !isLoopbackHostname(serverUrl.hostname)) {
    throw new Error(
      "PUBLIC_URL must be https, or http://localhost with your port (e.g. http://localhost:8000), because MCP clients refuse to sign in over http at any other address. To connect from other computers without https, set PUBLIC_URL to that localhost address, point clients at the server's own address and send MCP_AUTH_TOKEN as a bearer token.",
    )
  }

  // Credentials in the URL would be minted into every token's `iss`
  // claim and served by the discovery documents — refuse to start.
  if (urlHasCredentials(serverUrl)) {
    throw new Error("PUBLIC_URL must not contain credentials (user:password@)")
  }

  // A bare trailing ? or # parses to an empty search or hash, so check the raw string.
  if (publicUrl.includes("?") || publicUrl.includes("#")) {
    throw new Error("PUBLIC_URL must be a bare origin — no query string or fragment")
  }

  if (stripTrailingSlashes(serverUrl.pathname) !== "") {
    throw new Error(
      "PUBLIC_URL must be a bare origin — path prefixes are not supported (e.g. https://vault.example.com)",
    )
  }

  return serverUrl
}

/** Parses the settings that name vault folders, and the daily notes' filename
 *  format. A blank value takes the default, as an unset one does. */
const parseVaultFolderSettings = (
  env: Record<string, string | undefined>,
): Pick<
  VaultConfig,
  | "memoryDir"
  | "dailyNotesFolder"
  | "dailyNotesFormat"
  | "protectedPathsOverride"
  | "orphanExcludeFoldersOverride"
> => {
  const memoryDirRaw = env.MEMORY_DIR?.trim()
  const dailyNotesFolderRaw = env.DAILY_NOTES_FOLDER?.trim()
  const dailyNotesFormatRaw = env.DAILY_NOTES_FORMAT?.trim()
  const protectedPathsRaw = env.PROTECTED_PATHS?.trim()
  const orphanExcludeFoldersRaw = env.ORPHAN_EXCLUDE_FOLDERS?.trim()

  return {
    memoryDir: memoryDirRaw ? vaultFolderName.parse(memoryDirRaw) : "About Me",
    dailyNotesFolder: dailyNotesFolderRaw ? parseDailyNotesFolder(dailyNotesFolderRaw) : undefined,
    dailyNotesFormat: dailyNotesFormatRaw
      ? validateDailyNotesFormat(dailyNotesFormatRaw)
      : undefined,
    protectedPathsOverride: protectedPathsRaw ? parseVaultFolderList(protectedPathsRaw) : null,
    orphanExcludeFoldersOverride: orphanExcludeFoldersRaw
      ? parseVaultFolderList(orphanExcludeFoldersRaw)
      : null,
  }
}

// ── Config type ────────────────────────────────────────────────

export type VaultConfig = Readonly<{
  /** When false, the memory layer is fully disabled — bootstrap is skipped,
   *  memory tools are hidden, and server metadata omits memory references. */
  memoryEnabled: boolean
  /** When false, file tools (vault_read_file, vault_write_file, vault_delete_file, vault_move_file, vault_list_files, vault_get_upload_link) are hidden —
   *  tool registration is skipped and server metadata omits file tool
   *  references. File config vars are still parsed when disabled. */
  fileToolsEnabled: boolean
  /** When true, the server is read-only: every tool that writes to the vault
   *  is hidden, the memory-review prompt is unregistered, memory bootstrap is
   *  skipped, and server metadata omits write references. Search-index and
   *  OAuth SQLite writes are unaffected — infrastructure, not vault writes.
   *  Set via READONLY_MODE, and always true when syncMode is one-way. */
  readOnlyMode: boolean
  /** Individual tools hidden from registration — the per-tool escape hatch.
   *  Purely subtractive: it cannot re-enable a tool another setting already
   *  hides, and it has no effect on indexing, memory bootstrap, or the file
   *  watcher. Set via DISABLED_TOOLS (comma-separated tool names; unknown names
   *  fail the boot). */
  disabledTools: ReadonlySet<ToolName>
  /** When true, vault_get_upload_link hands out one-time upload links and the
   *  server answers PUT /upload, so an agent with curl can send a file whose
   *  bytes never pass through its context. Off by default because the route
   *  takes requests without an MCP access token: the link's code, sent as a
   *  bearer token, is the credential. Set via UPLOAD_LINKS_ENABLED. */
  uploadLinksEnabled: boolean
  /** When true, an app can sign in with a Client ID Metadata Document in place
   *  of registering, and the server downloads that document from the address
   *  the app sends. When false, a new sign-in registers the app. Sign-ins
   *  already made keep working either way. Set via CIMD_ENABLED. */
  cimdEnabled: boolean
  /** When false, the dashboard has no section for the signed-in apps and /oauth/sign-ins
   *  answers 404, so nobody can list those apps, sign one out or make a member secret in
   *  a browser. Signing in works the same either way. Set via SIGN_INS_PAGE_ENABLED. */
  signInsPageEnabled: boolean
  installMethod: InstallMethod | undefined
  /** Number of proxy hops trusted when deriving the client IP from
   *  X-Forwarded-For (Express `trust proxy`). With 0 — the default — req.ip
   *  is the socket peer and injected forwarding headers are ignored. Set to
   *  1 when a single reverse proxy that adds the address each request came
   *  from to X-Forwarded-For (Caddy, Cloudflare Tunnel, nginx with
   *  `$proxy_add_x_forwarded_for`) sits in front of the server. Set via
   *  TRUST_PROXY_HOPS. */
  trustProxyHops: number
  /** How many entries from the end of the RFC 7239 Forwarded header's
   *  `for=` list (https://www.rfc-editor.org/rfc/rfc7239) to reach the
   *  client IP used for rate limiting and request logs. Any client can
   *  send this header, so it is only safe to read when the proxy
   *  connecting to this server writes it (e.g. AWS API Gateway).
   *
   *  - `0` (default) — ignore the header.
   *  - `1` — the proxy's appended peer is the client.
   *  - `2` — a CDN fronts the proxy, so the last element names the CDN.
   *
   *  Set via TRUST_FORWARDED_HOPS. */
  trustForwardedHops: number
  /** Reads the client IP for rate limiting and request logs from a
   *  `CDN-Client-IP` header holding exactly one IP address. Set via
   *  TRUST_CDN_CLIENT_IP_HEADER.
   *
   *  - Use it where the proxy's Forwarded header names no client, as behind
   *    an API Gateway that requires the CDN's client certificate.
   *  - Any other header value falls back to the Forwarded header, then to
   *    req.ip, which Express reads from X-Forwarded-For at TRUST_PROXY_HOPS.
   *  - Any client can send this header, so it is only safe when a CDN that
   *    overwrites it is the only way to reach the server. */
  trustCdnClientIpHeader: boolean
  memoryDir: string
  /** Sets the daily notes folder, taking precedence over
   *  .obsidian/daily-notes.json.
   *  Per-field precedence: env setting → daily-notes.json → fallback
   *  ("Daily Notes"). Set via DAILY_NOTES_FOLDER; "/" (the vault root) loads
   *  as "", so test `!== undefined`, not truthiness, for a set value. */
  dailyNotesFolder?: string | undefined
  /** Sets the daily notes filename format (moment tokens, matching
   *  Obsidian's setting), taking precedence over .obsidian/daily-notes.json.
   *  Per-field precedence: env setting → daily-notes.json → fallback
   *  ("YYYY-MM-DD"). Set via DAILY_NOTES_FORMAT. */
  dailyNotesFormat?: string | undefined
  /** The folders PROTECTED_PATHS lists, in vaultFolderName's spelling; null
   *  when unset, in which case the protected set (memory dir + daily notes
   *  folder) is resolved per call. */
  protectedPathsOverride: readonly string[] | null
  /** Null uses per-call defaults; an empty list excludes no folders. */
  orphanExcludeFoldersOverride: readonly string[] | null
  serviceDocumentationUrl: string
  /** When true, the embedding pipeline is active — notes are chunked, embedded
   *  via a local ONNX model, and stored in sqlite-vec for vector search. When
   *  false, no model is loaded, no vector tables are created, and search uses
   *  FTS5 only. */
  embeddingEnabled: boolean
  /** The embedding model and how texts are passed to it. Changing anything but
   *  the query prefix re-embeds the whole vault at the next start. Set via
   *  EMBEDDING_MODEL, EMBEDDING_DIMENSIONS, EMBEDDING_QUERY_PREFIX and
   *  EMBEDDING_PASSAGE_PREFIX. Only takes effect when embeddingEnabled is true, but
   *  is still parsed when it is false. */
  embedderSettings: EmbedderSettings
  /** Controls cross-encoder reranking after RRF fusion in hybrid search.
   *  "blended" applies position-aware score blending.
   *  "none" skips reranking entirely — no model download, RRF-only ordering.
   *  Only takes effect when embeddingEnabled is true. */
  rerankMode: "none" | "blended"
  /** The cross-encoder model and the precision of the model's weights, set via RERANKER_MODEL and
   *  RERANKER_DTYPE.
   *  - Changing either setting re-embeds nothing. The next search downloads the files the new value
   *    needs that are not on disk yet. Each commit has its own files.
   *  - The settings only take effect when rerankMode is "blended" and embeddingEnabled is true, but
   *    both settings are always parsed. */
  rerankerSettings: RerankerSettings
  /** "Windows mode": the vault is bind-mounted from a Windows drive into Docker
   *  Desktop, so it crosses the Docker Desktop ↔ WSL2 bridge. Enables filesystem
   *  polling for the watcher (inotify doesn't cross the bridge) and a
   *  rename-based exclusive write for moves and new notes and files (hard
   *  links aren't supported there).
   *  Set via WINDOWS_MODE; safe to leave on for any Windows setup. */
  windowsBindMount: boolean
  /** Per-read byte cap for vault_read_file (memory guard); a PDF above it is
   *  found in search by name only. It also caps what an upload link takes,
   *  where a lower limit can apply:
   *  - an image or a PDF: proxyMaxBodyBytes, when it is set
   *  - any other file: 5 MiB, the largest body POST /mcp parses
   *  Set via MAX_FILE_BYTES. */
  maxFileBytes: number
  /** The largest request body the proxy in front of the server passes on, or
   *  undefined when no limit is known. The server uses it only to cap the size
   *  vault_get_upload_link reports, and an upload link accepts, for an image or
   *  a PDF.
   *  Set via PROXY_MAX_BODY_BYTES. */
  proxyMaxBodyBytes: number | undefined
  /** Byte budget for image output after downscale/recompress, in binary bytes
   *  BEFORE base64 encoding. The default fits Claude Code's MCP output token
   *  cap (base64 expands ~4/3, then tokenizes at roughly 3 chars/token).
   *  Set via MAX_IMAGE_OUTPUT_BYTES; raise for clients with looser caps. */
  maxImageOutputBytes: number
  /** Maximum number of PDF pages to render as images when raw: true is set on
   *  vault_read_file. The per-page byte budget is maxImageOutputBytes divided
   *  evenly across the rendered pages. Set via MAX_PDF_RENDER_PAGES. */
  maxPdfRenderPages: number
  /** True when this is a `:remote` deploy with Obsidian Sync. Set by
   *  `ENV OBSIDIAN_SYNC=true` baked into the `:remote` Docker target. */
  obsidianSyncEnabled: boolean
  /** The direction Obsidian Sync runs in, or undefined without Obsidian Sync.
   *  "pull-only" and "mirror-remote" are one-way: nothing on the server is
   *  uploaded. Set via SYNC_MODE. */
  syncMode: SyncMode | undefined
  /** The SQLite file where the `:remote` image's Sync client lists the files it
   *  holds. init-first-sync sets SYNC_STATE_DB_PATH at boot, and this is
   *  undefined when it did not, as on the local image. It is not a setting for
   *  users. */
  syncStateDbPath: string | undefined
  /** Days a note or file this server moved to `.trash/` is kept before the retention
   *  sweep removes it; null (TRASH_RETENTION_DAYS=none) keeps entries
   *  forever. Only entries the server itself trashed under the `system`
   *  trash setting are swept — Obsidian's own trash entries are never
   *  touched. */
  trashRetentionDays: number | null
  /** When true, the server keeps a file's text just before each change it makes,
   *  and serves the version tools. When false it records nothing, hides the
   *  tools and lets versions kept before expire. Set via
   *  VERSION_HISTORY_ENABLED. */
  versionHistoryEnabled: boolean
  /** Days a version is kept. Set via VERSION_HISTORY_RETENTION_DAYS. */
  versionHistoryRetentionDays: number
  /** The most disk space version history takes; past it the oldest versions
   *  leave first. Set via VERSION_HISTORY_MAX_BYTES. */
  versionHistoryMaxBytes: number
  /** The property vault_write_note sets to the name of the member whose app
   *  creates a note, when the call left the property out; undefined turns
   *  the default off. Set via AUTHOR_PROPERTY. */
  authorProperty: string | undefined
}>

// ── Loader ─────────────────────────────────────────────────────

/** Loads and validates config from env vars. Pass a custom env record
 *  for testing — defaults to process.env when omitted. */
export const loadConfig = (env: Record<string, string | undefined> = process.env): VaultConfig => {
  const vaultFolderSettings = parseVaultFolderSettings(env)

  const serviceDocumentationUrl = env.SERVICE_DOCUMENTATION_URL?.trim()
    ? z.string().url().parse(env.SERVICE_DOCUMENTATION_URL.trim())
    : "https://github.com/aliasunder/vault-cortex"

  // env-var's .asBool() parses true/false/1/0 and fails fast on anything else.
  const memoryEnabled = envVar.from(env).get("MEMORY_ENABLED").default("true").asBool()

  const fileToolsEnabled = envVar.from(env).get("FILE_TOOLS_ENABLED").default("true").asBool()

  const obsidianSyncEnabled = envVar.from(env).get("OBSIDIAN_SYNC").default("false").asBool()
  const syncStateDbPath = envVar.from(env).get("SYNC_STATE_DB_PATH").asString() || undefined

  // The local image runs no Sync client, so a SYNC_MODE there means nothing.
  const syncMode = obsidianSyncEnabled ? readSyncMode(env) : undefined

  // An explicit READONLY_MODE=false can't keep write tools on in one-way sync:
  // the compose files write false when the user sets nothing, so the two look
  // the same here.
  const readOnlySetting = envVar.from(env).get("READONLY_MODE").default("false").asBool()
  const readOnlyMode = readOnlySetting || isOneWaySync(syncMode)

  const cimdEnabled = envVar.from(env).get("CIMD_ENABLED").default("true").asBool()

  const signInsPageEnabled = envVar.from(env).get("SIGN_INS_PAGE_ENABLED").default("true").asBool()

  const uploadLinksEnabled = envVar.from(env).get("UPLOAD_LINKS_ENABLED").default("false").asBool()

  // Unknown names are rejected at boot: a typo that silently disabled
  // nothing would leave the operator believing a tool is off when it isn't.
  const disabledToolsRaw = env.DISABLED_TOOLS?.trim()
  const disabledToolEntries = disabledToolsRaw ? splitCommaSeparatedValues(disabledToolsRaw) : []
  const disabledTools: ReadonlySet<ToolName> = new Set(
    disabledToolEntries.map((toolName) => {
      if (!isToolName(toolName)) {
        throw new Error(`env-var: "DISABLED_TOOLS" contains an unknown tool name: "${toolName}"`)
      }
      return toolName
    }),
  )

  // Default 0: req.ip is the socket peer, so an injected X-Forwarded-For
  // can't shift a client into a fresh rate-limit bucket. A deployment
  // behind proxies opts into one hop per proxy it controls.
  const trustProxyHops = envVar.from(env).get("TRUST_PROXY_HOPS").default("0").asIntPositive()

  const embeddingEnabled = envVar.from(env).get("EMBEDDING_ENABLED").default("true").asBool()

  const embedderSettings = parseEmbedderSettings(env)

  const rerankMode = z
    .enum(["none", "blended"])
    .parse(envVar.from(env).get("RERANK_MODE").default("blended").asString())

  const rerankerSettings = parseRerankerSettings(env)

  const windowsBindMount = envVar.from(env).get("WINDOWS_MODE").default("false").asBool()

  // The default is 50 MiB, the highest limit found among other MCP servers
  // that read files.
  const maxFileBytes = requireNonZero(
    "MAX_FILE_BYTES",
    envVar.from(env).get("MAX_FILE_BYTES").default("52428800").asIntPositive(),
  )

  // The deploy compose files and docker-compose.local.yml pass the setting
  // through as ${PROXY_MAX_BODY_BYTES:-}, which sends a blank when the user
  // sets nothing.
  const proxyMaxBodyBytesSetting = readBlankAsUnset(env, "PROXY_MAX_BODY_BYTES").asIntPositive()
  const proxyMaxBodyBytes =
    proxyMaxBodyBytesSetting === undefined
      ? undefined
      : requireNonZero("PROXY_MAX_BODY_BYTES", proxyMaxBodyBytesSetting)

  // 48 KiB binary ≈ 64 KiB base64 ≈ ~21k tokens — under Claude Code's 25k-token
  // MCP output cap with headroom for the metadata text block.
  const maxImageOutputBytes = requireNonZero(
    "MAX_IMAGE_OUTPUT_BYTES",
    envVar.from(env).get("MAX_IMAGE_OUTPUT_BYTES").default("49152").asIntPositive(),
  )

  const maxPdfRenderPages = requireNonZero(
    "MAX_PDF_RENDER_PAGES",
    envVar.from(env).get("MAX_PDF_RENDER_PAGES").default("5").asIntPositive(),
  )

  // "none" keeps trashed entries forever (default-on features get an explicit
  // sentinel off switch). asIntPositive admits 0, and a zero-day retention
  // would purge every entry on each sweep — reject it like the byte caps.
  const trashRetentionDaysRaw = env.TRASH_RETENTION_DAYS?.trim()
  const trashRetentionDays =
    trashRetentionDaysRaw === "none"
      ? null
      : requireNonZero(
          "TRASH_RETENTION_DAYS",
          envVar.from(env).get("TRASH_RETENTION_DAYS").default("30").asIntPositive(),
        )

  // Default 0 (header ignored): without a proxy that writes the Forwarded
  // header (e.g. AWS API Gateway), the header is client-supplied — trusting
  // it by default would let any client choose its own rate-limit bucket.
  // Mirrors TRUST_PROXY_HOPS, where 0 is also "no trusted proxy".
  const trustForwardedHops = envVar
    .from(env)
    .get("TRUST_FORWARDED_HOPS")
    .default("0")
    .asIntPositive()

  // TRUST_FORWARDED_HEADER was folded into TRUST_FORWARDED_HOPS. A deployment
  // still setting it gets the new default silently otherwise, so say so.
  if (env.TRUST_FORWARDED_HEADER !== undefined) {
    logger.warn(
      "TRUST_FORWARDED_HEADER is no longer read — set TRUST_FORWARDED_HOPS instead (0 ignores the Forwarded header, 1 trusts the proxy that writes it)",
    )
  }

  // Default false (header ignored), as with TRUST_FORWARDED_HOPS. Without a
  // CDN that overwrites the header on every request, its value is whatever
  // the client sent.
  const trustCdnClientIpHeader = envVar
    .from(env)
    .get("TRUST_CDN_CLIENT_IP_HEADER")
    .default("false")
    .asBool()

  const authorProperty = readBlankAsUnset(env, "AUTHOR_PROPERTY").asString()

  return Object.freeze({
    memoryEnabled,
    fileToolsEnabled,
    readOnlyMode,
    disabledTools,
    uploadLinksEnabled,
    cimdEnabled,
    signInsPageEnabled,
    installMethod: readInstallMethod(env),
    trustProxyHops,
    trustForwardedHops,
    trustCdnClientIpHeader,
    ...vaultFolderSettings,
    serviceDocumentationUrl,
    embeddingEnabled,
    embedderSettings,
    rerankMode,
    rerankerSettings,
    windowsBindMount,
    maxFileBytes,
    proxyMaxBodyBytes,
    maxImageOutputBytes,
    maxPdfRenderPages,
    trashRetentionDays,
    ...parseVersionHistorySettings(env),
    obsidianSyncEnabled,
    syncMode,
    syncStateDbPath,
    authorProperty,
  })
}
