/** Asks which optional settings to change, then each picked setting's new value. */

import type { Mode } from "../adapters/docker.js"
import type { Prompts } from "../adapters/prompts.js"
import { parseEnvValues, readEnvValue } from "../rules/env-values.js"
import {
  defaultedSettingValue,
  describeInvalidVaultFolder,
  describeSettingHint,
  effectiveSettingValue,
  isValidTimezone,
  listOfferedSettings,
  type OptionalSetting,
} from "../rules/optional-settings.js"
import type { PortsInUse } from "../rules/ports.js"
import { askFreePort } from "./port-prompt.js"

/**
 * Re-prompts until the answer is a zone the runtime recognizes. A blank
 * answer keeps the current timezone, or leaves TZ unset when there is none.
 */
const askTimezone = async (
  currentValue: string | undefined,
  prompts: Prompts,
): Promise<string | undefined> => {
  const typedAnswer = (
    await prompts.text("Your IANA timezone:", {
      defaultValue: currentValue,
      placeholder: "America/New_York",
    })
  ).trim()
  // The prompt applies its default only to an empty answer, so spaces alone fall back here.
  const answer = typedAnswer || currentValue

  if (!answer) {
    prompts.log("Left unset — the server uses UTC.")
    return undefined
  }
  if (isValidTimezone(answer)) return answer
  prompts.error(
    `"${answer}" is not a recognized IANA timezone (e.g. America/New_York, Europe/London).`,
  )
  return askTimezone(currentValue, prompts)
}

/** Re-prompts until the answer is a non-empty folder name. */
const askFolder = async (
  params: {
    question: string
    /** The folder the server uses now, which an empty answer keeps. */
    effectiveFolder: string
    defaultFolder: string
  },
  prompts: Prompts,
): Promise<string> => {
  const { question, effectiveFolder, defaultFolder } = params
  const answer = (
    await prompts.text(question, {
      defaultValue: effectiveFolder,
      placeholder: defaultFolder,
    })
  ).trim()

  const folderError =
    answer === "" ? "The folder name can't be empty." : describeInvalidVaultFolder(answer)

  if (!folderError) return answer
  prompts.error(folderError)
  return askFolder(params, prompts)
}

/**
 * Text prompt for a setting whose absence is meaningful — the server falls
 * back to the vault's own config when the var is unset. Blank-when-unset
 * writes nothing; blank-when-set keeps the current value. Returns undefined
 * on skip or no-op so the caller never rewrites for nothing. No removal
 * path — clearing is a manual .env edit.
 */
const askOptionalText = async (
  params: {
    question: string
    placeholder: string
    currentValue: string | undefined
  },
  prompts: Prompts,
): Promise<string | undefined> => {
  const { question, placeholder, currentValue } = params
  const answer = (
    await prompts.text(question, {
      defaultValue: currentValue,
      // The server reads an empty .env value as unset.
      placeholder: currentValue ? "blank = keep the current value" : placeholder,
    })
  ).trim()

  if (answer !== "" && answer !== currentValue) return answer
  if (!currentValue) {
    prompts.log("Left unset — the server reads this setting from your vault's own config.")
    return undefined
  }
  prompts.log(`Kept the current value (${currentValue}).`)
  return undefined
}

/**
 * Routes a picked setting to its kind's prompt and returns the .env value —
 * or undefined when an optionalText or timezone prompt was left blank
 * (nothing to write).
 */
const askSettingValue = async (
  params: { setting: OptionalSetting; currentValue: string | undefined; portsInUse: PortsInUse },
  prompts: Prompts,
): Promise<string | undefined> => {
  const { setting, currentValue, portsInUse } = params
  switch (setting.kind) {
    case "toggle": {
      const currentlyEnabled = defaultedSettingValue(setting, currentValue) !== "false"
      const enabled = await prompts.confirm(setting.question, currentlyEnabled)
      return String(enabled)
    }
    case "port":
      return askFreePort(
        { suggestedPort: defaultedSettingValue(setting, currentValue), portsInUse },
        prompts,
      )
    case "timezone":
      return askTimezone(currentValue, prompts)
    case "folder":
      return askFolder(
        {
          question: setting.question,
          effectiveFolder: defaultedSettingValue(setting, currentValue),
          defaultFolder: setting.defaultValue,
        },
        prompts,
      )
    case "optionalText": {
      const value = await askOptionalText(
        {
          question: setting.question,
          placeholder: setting.placeholder,
          currentValue,
        },
        prompts,
      )

      if (value && setting.validate) {
        const error = setting.validate(value)

        if (error) {
          prompts.error(error)
          return askSettingValue(params, prompts)
        }
      }
      return value
    }
    case "choice":
      return prompts.select(
        setting.question,
        setting.choices,
        defaultedSettingValue(setting, currentValue),
      )
  }
}

/**
 * The guided optional-settings flow shared by init and configure:
 * - one multiselect chooser (enter with nothing picked = change nothing), then
 *   one prompt per picked setting;
 * - returns the chosen values keyed by var name, which the caller applies with
 *   applyPickedSettings.
 */
export const askOptionalSettings = async (
  params: {
    mode: Mode
    envContent: string
    /** Ports other containers publish, which the port prompt refuses; empty when Docker can't be asked. */
    portsInUse: PortsInUse
  },
  prompts: Prompts,
): Promise<Record<string, string>> => {
  const { mode, envContent, portsInUse } = params
  // Hints, prompt defaults and the kept-value check use the value that takes
  // effect, so each one reads the parsed value, quotes removed.
  const envValues = parseEnvValues(envContent)
  const offeredSettings = listOfferedSettings(mode)
  const chooserOptions = offeredSettings.map((setting) => ({
    value: setting.name,
    label: setting.label,
    hint: describeSettingHint(setting, envValues),
  }))

  const pickedNames = await prompts.multiselect(
    "Any optional settings to change? (press enter to skip)",
    chooserOptions,
  )

  // Answers are gathered one at a time in the curated order, so the record
  // builds up inside a plain loop. A blank optionalText answer writes nothing,
  // and an answer the server reads the same as the current line is not a
  // change, because recording it would make the caller rewrite the file and
  // offer a restart for a setting that did not change.
  const overrides: Record<string, string> = {}
  for (const setting of offeredSettings) {
    if (!pickedNames.includes(setting.name)) continue
    const currentValue = readEnvValue(envValues, setting.name)
    const value = await askSettingValue({ setting, currentValue, portsInUse }, prompts)

    if (!value) continue
    if (value === effectiveSettingValue(setting, currentValue)) {
      prompts.log(`Kept the current value (${currentValue || value}).`)
      continue
    }
    overrides[setting.name] = value

    const turnedOn = setting.kind === "toggle" && value === "true"

    if (turnedOn && setting.buildAdviceAfterEnabling) {
      prompts.log(setting.buildAdviceAfterEnabling(mode))
    }
  }
  return overrides
}
