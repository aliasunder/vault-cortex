import {
  assertSingleLineEnvValues,
  parseEnvValues,
  readEnvValue,
  readPortText,
} from "./env-values.js"
import { DEFAULT_PORT, isValidPort } from "./ports.js"

/** The .env values that tell one install on a machine apart from another. */
export type InstanceIdentity = {
  /**
   * Read from the folder's existing .env, without surrounding quotes, when
   * init runs again over it.
   */
  carried: Record<string, string>
  /**
   * Chosen in this run, by flag or prompt. A `http://localhost:<port>`
   * PUBLIC_URL follows a chosen PORT.
   */
  chosen: Record<string, string>
}

/**
 * Matches every full active (uncommented) assignment line for a var, with any
 * spaces or tabs before it, so a rewrite takes them off. Built fresh per use,
 * because the /g flag makes an instance stateful via lastIndex.
 */
const activeLinesPattern = (name: string): RegExp => new RegExp(`^[ \\t]*${name}=.*$`, "gm")

/** Matches the full commented-out assignment line (`# VAR=...`) for a var. */
const commentedLinePattern = (name: string): RegExp => new RegExp(`^# ${name}=.*$`, "m")

/**
 * Matches an env line whose value is wrapped in matching quotes. Spaces or
 * tabs before the opening quote are taken off with it, as Compose reads them.
 */
const QUOTED_ENV_VALUE = /^([ \t]*[A-Za-z_][A-Za-z0-9_]*=)[ \t]*(["'])(.*)\2(\s*)$/gm

/**
 * Returns the .env text with the surrounding quotes taken off each wholly
 * quoted value, as Compose takes them off:
 * - `docker run --env-file` keeps quotes as part of a value
 *   (`VAULT_NAME="My Vault"` becomes `"My Vault"`);
 * - Compose also substitutes `$` and reads escapes such as `\n` inside double
 *   quotes, which docker run still reads as written.
 */
export const stripQuotedEnvValues = (envContent: string): string => {
  return envContent.replace(QUOTED_ENV_VALUE, "$1$3$4")
}

/**
 * Returns the .env text with each new value written into it:
 * - a variable that is already set gets the new value on every line that sets
 *   it, because docker --env-file uses the last one;
 * - a variable with only a commented-out line has that line uncommented;
 * - a variable with no line, as in a .env older than the setting, is added at
 *   the end.
 */
export const applyEnvValues = (envContent: string, newValues: Record<string, string>): string => {
  assertSingleLineEnvValues(newValues)

  return Object.entries(newValues).reduce((content, [name, value]) => {
    // Function replacements avoid $-pattern interpretation in values.
    if (activeLinesPattern(name).test(content)) {
      return content.replace(activeLinesPattern(name), () => `${name}=${value}`)
    }
    if (commentedLinePattern(name).test(content)) {
      return content.replace(commentedLinePattern(name), () => `${name}=${value}`)
    }
    return `${content.trimEnd()}\n\n${name}=${value}\n`
  }, envContent)
}

const buildLocalhostUrl = (port: string): string => `http://localhost:${port}`

/**
 * A PORT override moves the server, and the local quickstart derives
 * PUBLIC_URL (the OAuth issuer) from that port. When the current PUBLIC_URL
 * is exactly the derived http://localhost:<current port> form, it follows
 * the new port — otherwise the advertised OAuth discovery endpoints would
 * point at a port nothing listens on. A custom PUBLIC_URL (reverse proxy,
 * remote domain) is the user's own and is never touched.
 */
export const withPublicUrlOverride = (params: {
  overrides: Record<string, string>
  envContent: string
}): Record<string, string> => {
  const { overrides, envContent } = params
  const newPort = overrides.PORT

  if (!newPort) return overrides
  const envValues = parseEnvValues(envContent)
  const currentPort = readPortText(envValues)
  const currentPublicUrl = readEnvValue(envValues, "PUBLIC_URL")

  // A generated .env starts with PUBLIC_URL=http://localhost:8000, the default
  // port. When PORT was edited into a value that isn't a port, such as
  // PORT=abc, a URL that still names the default port follows the new port
  // too. So does one edited to the same bad value, such as http://localhost:abc.
  const followedPorts = isValidPort(currentPort)
    ? [currentPort]
    : [currentPort, String(DEFAULT_PORT)]
  const publicUrlFollowsPort = followedPorts.some(
    (followedPort) => currentPublicUrl === buildLocalhostUrl(followedPort),
  )

  if (!publicUrlFollowsPort) return overrides
  return { ...overrides, PUBLIC_URL: buildLocalhostUrl(newPort) }
}

/**
 * Warns about a picked PORT change that left PUBLIC_URL as it was:
 * withPublicUrlOverride never rewrites a custom URL, so it may still name
 * the old port. Returns undefined when there is nothing to warn about.
 */
const describePublicUrlKeptOnPortChange = (params: {
  envContent: string
  pickedSettings: Record<string, string>
  appliedSettings: Record<string, string>
}): string | undefined => {
  const { envContent, pickedSettings, appliedSettings } = params
  const envValues = parseEnvValues(envContent)
  const currentPublicUrl = readEnvValue(envValues, "PUBLIC_URL")
  const newPort = pickedSettings.PORT

  // On a re-run, --port can name the port the install already uses, which is
  // not a change.
  const portChanged = newPort !== readPortText(envValues)
  const publicUrlFollowedPort = Boolean(appliedSettings.PUBLIC_URL)

  if (!portChanged || publicUrlFollowedPort || !currentPublicUrl) return undefined

  // A localhost URL that already names the new port still reaches the server.
  const publicUrlNamesNewPort = currentPublicUrl === buildLocalhostUrl(newPort)

  if (publicUrlNamesNewPort) return undefined
  return `PORT changed — make sure PUBLIC_URL (${currentPublicUrl}) still reaches the server.`
}

/** The .env text after an edit, and what to warn the user about once it is written. */
type EditedEnv = {
  envContent: string
  /** Set when PUBLIC_URL may no longer reach the server. */
  publicUrlWarning: string | undefined
}

/**
 * Applies settings the user gave in this run, in the optional-settings
 * chooser or as the install's name and port. A PUBLIC_URL that names the
 * current port on localhost follows a picked PORT. Any other PUBLIC_URL stays,
 * with a warning unless it already names the new port on localhost.
 * `changedNames` lists every setting written, PUBLIC_URL included.
 */
export const applyPickedSettings = (
  currentEnv: { envContent: string; publicUrlWarning?: string | undefined },
  pickedSettings: Record<string, string>,
): EditedEnv & { changedNames: string[] } => {
  const { envContent } = currentEnv
  const appliedSettings = withPublicUrlOverride({ overrides: pickedSettings, envContent })
  return {
    envContent: applyEnvValues(envContent, appliedSettings),
    // An earlier warning is about the port before this edit, so a picked PORT replaces it.
    publicUrlWarning: pickedSettings.PORT
      ? describePublicUrlKeptOnPortChange({ envContent, pickedSettings, appliedSettings })
      : currentEnv.publicUrlWarning,
    changedNames: Object.keys(appliedSettings),
  }
}

/** Matches a `http://localhost:<port>` URL, capturing the port. */
const LOCALHOST_URL = /^http:\/\/localhost:(?<port>\d+)$/

/**
 * Warns when a `http://localhost:<port>` PUBLIC_URL names a port the install
 * does not use, such as after its PORT line was removed.
 */
const describeLocalhostPortMismatch = (envContent: string): string | undefined => {
  const envValues = parseEnvValues(envContent)
  const port = readPortText(envValues)
  const publicUrl = readEnvValue(envValues, "PUBLIC_URL")

  if (!publicUrl) return undefined
  const publicUrlPort = LOCALHOST_URL.exec(publicUrl)?.groups?.port

  if (!publicUrlPort || publicUrlPort === port) return undefined
  return `PUBLIC_URL (${publicUrl}) names port ${publicUrlPort}, but this install uses port ${port} — make sure it still reaches the server.`
}

/**
 * Writes the identity into freshly generated .env content, before the
 * optional-settings chooser reads it, so the chooser shows the identity's port
 * as current. A PUBLIC_URL that names the current port on localhost follows
 * the port:
 * - one generated or typed in this run follows a carried or a chosen port;
 * - a carried one is the user's own, so it follows only a chosen port. When it
 *   stays, the result warns if it may no longer reach the server.
 */
export const applyInstanceIdentity = (
  generatedEnvContent: string,
  identity: InstanceIdentity,
): EditedEnv => {
  const carriedSettings = identity.carried.PUBLIC_URL
    ? identity.carried
    : withPublicUrlOverride({ overrides: identity.carried, envContent: generatedEnvContent })
  const carriedEnvContent = applyEnvValues(generatedEnvContent, carriedSettings)
  const { envContent, publicUrlWarning } = applyPickedSettings(
    { envContent: carriedEnvContent },
    identity.chosen,
  )

  // Without a carried PUBLIC_URL, the URL was generated or typed in this run, so it is current.
  if (!identity.carried.PUBLIC_URL) return { envContent, publicUrlWarning: undefined }
  return {
    envContent,
    publicUrlWarning: publicUrlWarning ?? describeLocalhostPortMismatch(envContent),
  }
}
