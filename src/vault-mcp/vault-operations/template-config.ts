/** Template config — reads the settings of Obsidian's Templates core plugin,
 *  which Obsidian stores in `.obsidian/templates.json`. */

import { join } from "node:path"
import type { Logger } from "../../logger.js"
import { normalizePathSetting } from "../obsidian-markdown/vault-paths.js"
import { describeError } from "../../utils/describe-error.js"
import { readFileOrNull } from "../../utils/fs.js"
import { isRecord } from "../../utils/is-record.js"

type TemplateSettings = {
  /** The folder the user keeps templates in; "" when none is set. */
  folder: string
  /** The format of a `{{date}}` that names none. */
  dateFormat: string
  /** The format of a `{{time}}` that names none. */
  timeFormat: string
}

/** Obsidian's default formats for `{{date}}` and `{{time}}`. A note made from
 *  the daily template, in the daily notes folder, always uses them, whatever
 *  templates.json sets. */
export const DEFAULT_TEMPLATE_FORMATS = { dateFormat: "YYYY-MM-DD", timeFormat: "HH:mm" } as const

const DEFAULT_SETTINGS: TemplateSettings = { folder: "", ...DEFAULT_TEMPLATE_FORMATS }

/** The setting's text, or undefined when it is missing, empty or not text. */
const parseTextSetting = (settingValue: unknown): string | undefined => {
  return typeof settingValue === "string" && settingValue ? settingValue : undefined
}

/** Reads the Templates settings on every call, so a change in Obsidian applies
 *  to the next note. A missing file gives Obsidian's defaults. So does one that
 *  cannot be read or parsed, with a `warn`, because a wrong setting here only
 *  changes how a date is written or which folder an error names. */
export const readTemplateConfig = async (
  params: { vaultPath: string },
  logger: Logger,
): Promise<TemplateSettings> => {
  try {
    const fileContent = await readFileOrNull(join(params.vaultPath, ".obsidian", "templates.json"))

    if (fileContent === null) return DEFAULT_SETTINGS

    const parsedConfig: unknown = JSON.parse(fileContent)
    // Valid JSON can be `null` or a bare value, which has no keys to read.
    const settings = isRecord(parsedConfig) ? parsedConfig : {}
    return {
      folder: normalizePathSetting(parseTextSetting(settings.folder) ?? ""),
      dateFormat: parseTextSetting(settings.dateFormat) ?? DEFAULT_SETTINGS.dateFormat,
      timeFormat: parseTextSetting(settings.timeFormat) ?? DEFAULT_SETTINGS.timeFormat,
    }
  } catch (error) {
    logger.warn("cannot read templates config, using defaults", { error: describeError(error) })
    return DEFAULT_SETTINGS
  }
}
