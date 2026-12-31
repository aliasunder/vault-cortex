/** Which optional settings the guided flow offers, and the value each takes from a .env. */

import type { Mode } from "../adapters/docker.js"
import type { SelectOption } from "../adapters/prompts.js"
import { readEnvValue, type EnvValues } from "./env-values.js"
import { buildCreateOnlyAdvice, buildUploadLinksAdvice } from "./messages.js"
import { DEFAULT_PORT } from "./ports.js"

type OptionalSettingBase = {
  /** The .env variable name — doubles as the chooser's option value. */
  name: string
  /** Human label shown in the settings chooser. */
  label: string
  /**
   * A toggle var this setting has no effect without. When that toggle is
   * currently off, the chooser hint says so — the user learns the dependency
   * before spending a prompt on an inert value.
   */
  requiresToggle?: string
  /** Only offered in remote-mode flows (absent = offered in both modes). */
  remoteOnly?: true
}

/**
 * One optional .env setting the guided flow can change. `kind` selects the
 * prompt shape a picked setting gets: toggles use a yes/no confirm, port and
 * timezone use validated text inputs, folder requires a non-empty name,
 * optionalText writes nothing when left blank, and choice uses a single select.
 */
export type OptionalSetting =
  | (OptionalSettingBase & {
      kind: "toggle"
      question: string
      /** The server's default when the var is unset — seeds the confirm for
       *  an unset toggle. Omitted means enabled (the common case). */
      defaultEnabled?: boolean
      /** What the user may still need to check, printed when they turn the toggle on. */
      buildAdviceAfterEnabling?: (mode: Mode) => string
    })
  | (OptionalSettingBase & { kind: "port" })
  | (OptionalSettingBase & { kind: "timezone" })
  | (OptionalSettingBase & {
      kind: "folder"
      question: string
      defaultValue: string
    })
  | (OptionalSettingBase & {
      kind: "optionalText"
      question: string
      /** Ghost text while unset — no defaultValue because pre-filling would silently shadow the vault's own config. */
      placeholder: string
      /** Rejects a user-entered value — returns an error message, or undefined to accept. */
      validate?: (value: string) => string | undefined
    })
  | (OptionalSettingBase & {
      kind: "choice"
      question: string
      choices: SelectOption[]
      defaultValue: string
    })

/** Matches Moment.js [...] literal escape groups, splitting format spans from literal content. */
const MOMENT_BRACKET_ESCAPE = /\[([^\]]*)\]/g

/** Matches a value made only of forward or back slashes, which the server
 *  reads as the vault root. */
const VAULT_ROOT_FOLDER_RE = /^[\\/]+$/

/** Why a vault folder name is refused, or undefined when it is a vault-relative
 *  name. Matches the server's check: a backslash is a folder separator, and
 *  only a whole `..` segment is traversal, so `Notes..old` is a valid name. */
export const describeInvalidVaultFolder = (folderName: string): string | undefined => {
  const folderPath = folderName.replaceAll("\\", "/")

  if (folderPath.split("/").includes("..")) {
    return "Path traversal (..) is not allowed in folder names."
  }
  if (folderPath.startsWith("/")) {
    return "Absolute paths are not allowed — use a vault-relative folder name."
  }
  return undefined
}

// The settings users most often want to change.
// - Every other setting is only documented in the generated .env's comments,
//   because each extra prompt makes init longer.
// - A setting added here also joins the lists in settingsGuidance
//   (messages.ts) and cli/README.md.
const OPTIONAL_SETTINGS: OptionalSetting[] = [
  {
    kind: "toggle",
    name: "MEMORY_ENABLED",
    label: "Memory layer",
    question: "Enable the memory layer (About Me/ folder + memory tools)?",
  },
  {
    kind: "folder",
    name: "MEMORY_DIR",
    label: "Memory folder",
    question: "Vault folder for the memory files:",
    defaultValue: "About Me",
    requiresToggle: "MEMORY_ENABLED",
  },
  {
    kind: "optionalText",
    name: "DAILY_NOTES_FOLDER",
    label: "Daily notes folder",
    question: "Vault folder for daily notes:",
    placeholder: "blank = use your vault's daily notes settings",
    validate: (value) => {
      // "/" names the vault root, so the absolute-path check must not catch it.
      if (VAULT_ROOT_FOLDER_RE.test(value)) return undefined
      return describeInvalidVaultFolder(value)
    },
  },
  {
    kind: "optionalText",
    name: "DAILY_NOTES_FORMAT",
    label: "Daily notes format",
    question: "Filename date format for daily notes (e.g. YYYY-MM-DD):",
    placeholder: "blank = use your vault's daily notes settings",
    validate: (value) => {
      // The server refuses any ".." in a format; in a folder name, only a whole ".." segment.
      if (value.includes("..")) return "Date format must not contain path traversal (..)."
      if (value.startsWith("/")) return "Date format must not start with a path separator."
      if (value.endsWith("/")) return "Date format must not end with a path separator."
      // Moment format tokens are all letters — digits outside of [...]
      // bracket escapes are almost always a mistake.
      // A split on a capturing regex puts each bracket's content at an odd
      // index, so the even indexes hold the format text outside brackets.
      const formatSegments = value.split(MOMENT_BRACKET_ESCAPE)
      const hasDigitsInFormat = formatSegments.some(
        (segment, index) => index % 2 === 0 && /\d/.test(segment),
      )

      if (hasDigitsInFormat)
        return "Date format should use Moment tokens (YYYY, MM, DD), not digits — wrap literal text in [...] brackets."
      return undefined
    },
  },
  {
    kind: "toggle",
    name: "FILE_TOOLS_ENABLED",
    label: "File tools",
    question:
      "Enable file tools (read images and PDFs, read and write other non-Markdown files, and move or delete any of them)?",
  },
  {
    kind: "toggle",
    name: "UPLOAD_LINKS_ENABLED",
    label: "Upload links",
    question:
      "Enable upload links (an agent that can run commands sends a large image, PDF or text file straight to the vault; anyone holding a link's one-time code can write that one file)?",
    defaultEnabled: false,
    // Read-only mode hides the link tool too, but requiresToggle names only a
    // toggle that must be on, so the advice after a yes covers it.
    requiresToggle: "FILE_TOOLS_ENABLED",
    buildAdviceAfterEnabling: buildUploadLinksAdvice,
  },
  {
    kind: "toggle",
    name: "READONLY_MODE",
    label: "Read-only mode",
    question: "Run the server in read-only mode (hide all tools that change the vault)?",
    defaultEnabled: false,
  },
  {
    kind: "toggle",
    name: "CREATE_ONLY_MODE",
    label: "Create-only mode",
    question:
      "Run the server in create-only mode (agents can add notes and files but not change any that exist, so they can't add tasks or memory entries either)?",
    defaultEnabled: false,
    buildAdviceAfterEnabling: buildCreateOnlyAdvice,
  },
  {
    kind: "toggle",
    name: "EMBEDDING_ENABLED",
    label: "Semantic search",
    question:
      "Enable semantic search embeddings (finds notes by meaning, built in the background after startup)?",
  },
  { kind: "port", name: "PORT", label: "Host port" },
  { kind: "timezone", name: "TZ", label: "Timezone" },
  {
    kind: "choice",
    name: "SYNC_MODE",
    label: "Sync direction",
    question: "Obsidian Sync direction:",
    choices: [
      {
        value: "bidirectional",
        label: "Bidirectional",
        hint: "pull remote changes and push server-side edits",
      },
      {
        value: "pull-only",
        label: "Pull-only",
        hint: "only receive changes; the server is read-only",
      },
      {
        value: "mirror-remote",
        label: "Mirror remote",
        hint: "only receive changes, undo any made by hand; the server is read-only",
      },
    ],
    defaultValue: "bidirectional",
    remoteOnly: true,
  },
]

/** The toggle spellings the server's env-var asBool accepts, in any case, and the state each means. */
const TOGGLE_VALUE_BY_SPELLING: ReadonlyMap<string, "true" | "false"> = new Map([
  ["true", "true"],
  ["1", "true"],
  ["false", "false"],
  ["0", "false"],
])

/** The setting kinds the server gives a default, so an unset line still has a value. */
type DefaultedSetting = Extract<OptionalSetting, { kind: "toggle" | "port" | "folder" | "choice" }>

/**
 * The value a defaulted setting takes from its own .env text, in the spelling
 * the setting's prompt returns. Prompts start from it, and an answer equal to
 * it is not a change. A one-way SYNC_MODE makes the server read-only whatever
 * this returns for READONLY_MODE.
 * - An unset line means the setting's default, and so does an empty one for
 *   every kind but a toggle.
 * - A toggle reads as "true" or "false" from any spelling the server accepts.
 *   Any other text stops the server at boot, and so does an empty line for most
 *   toggles, because `docker run --env-file` passes it on as an empty value. Either one is
 *   returned as written, so it matches no answer and confirming the toggle
 *   rewrites the line.
 */
export const defaultedSettingValue = (
  setting: DefaultedSetting,
  envText: string | undefined,
): string => {
  switch (setting.kind) {
    case "toggle":
      if (envText === undefined) return String(setting.defaultEnabled ?? true)
      return TOGGLE_VALUE_BY_SPELLING.get(envText.toLowerCase()) ?? envText
    case "port":
      return envText || String(DEFAULT_PORT)
    case "folder":
    case "choice":
      return envText || setting.defaultValue
  }
}

/** The value any setting takes from its own .env text; one with no default is that text. */
export const effectiveSettingValue = (
  setting: OptionalSetting,
  envText: string | undefined,
): string | undefined => {
  switch (setting.kind) {
    case "toggle":
    case "port":
    case "folder":
    case "choice":
      return defaultedSettingValue(setting, envText)
    case "timezone":
    case "optionalText":
      return envText
  }
}

/**
 * The engine's own IANA zone validation: Intl.DateTimeFormat throws a
 * RangeError for an unknown timeZone, so no hand-rolled zone list to drift.
 */
export const isValidTimezone = (value: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** The settings the chooser lists for a mode, in the order their prompts run. */
export const listOfferedSettings = (mode: Mode): OptionalSetting[] => {
  return OPTIONAL_SETTINGS.filter((setting) => !setting.remoteOnly || mode === "remote")
}

/** A setting's chooser hint: its variable, its current .env value, and a note while a toggle it needs is off. */
export const describeSettingHint = (setting: OptionalSetting, envValues: EnvValues): string => {
  const currentValue = readEnvValue(envValues, setting.name)
  const valueHint = `${setting.name} · currently ${currentValue || "not set"}`

  if (!setting.requiresToggle) return valueHint

  const requiredToggle = OPTIONAL_SETTINGS.find(
    (candidate) => candidate.name === setting.requiresToggle,
  )
  const requiredToggleOff =
    requiredToggle &&
    effectiveSettingValue(requiredToggle, readEnvValue(envValues, requiredToggle.name)) === "false"

  return requiredToggleOff
    ? `${valueHint} · not used while ${requiredToggle.label} is off`
    : valueHint
}
