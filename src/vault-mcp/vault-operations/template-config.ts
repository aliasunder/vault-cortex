/** Template config — reads the settings of Obsidian's Templates core plugin,
 *  which Obsidian stores in `.obsidian/templates.json`. */

import { join } from "node:path"
import type { Logger } from "../../logger.js"
import { parseFormatSetting } from "../obsidian-markdown/moment-format.js"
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
 *  the daily template always uses them, whatever templates.json sets. */
export const DEFAULT_TEMPLATE_FORMATS = { dateFormat: "YYYY-MM-DD", timeFormat: "HH:mm" } as const

const DEFAULT_SETTINGS: TemplateSettings = { folder: "", ...DEFAULT_TEMPLATE_FORMATS }

/** Reads the Templates settings on every call, so a change in Obsidian applies
 *  to the next note. A missing file gives Obsidian's defaults. So does one that
 *  cannot be read or parsed, with a `warn`: the settings only format dates and
 *  word one error. */
export const readTemplateConfig = async (
  vaultPath: string,
  logger: Logger,
): Promise<TemplateSettings> => {
  try {
    const fileContent = await readFileOrNull(join(vaultPath, ".obsidian", "templates.json"))

    if (fileContent === null) return DEFAULT_SETTINGS

    const parsedConfig: unknown = JSON.parse(fileContent)
    // Valid JSON can be `null` or a bare value, which has no keys to read.
    const settings = isRecord(parsedConfig) ? parsedConfig : {}
    return {
      folder: typeof settings.folder === "string" ? normalizePathSetting(settings.folder) : "",
      dateFormat: parseFormatSetting(settings.dateFormat, DEFAULT_SETTINGS.dateFormat),
      timeFormat: parseFormatSetting(settings.timeFormat, DEFAULT_SETTINGS.timeFormat),
    }
  } catch (error) {
    logger.warn("cannot read templates config, using defaults", { error: describeError(error) })
    return DEFAULT_SETTINGS
  }
}
