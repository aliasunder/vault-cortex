/** Note templates: creates a note from one of the vault's template notes. */

import { posix } from "node:path"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import {
  joinNoteKeepingBlock,
  splitNoteKeepingBlock,
  UnkeepableOpeningBlockError,
  UnsupportedPropertiesBlockError,
} from "../obsidian-markdown/frontmatter.js"
import { mergePropertiesIntoBlock } from "../obsidian-markdown/properties-block-edits.js"
import {
  expandPeriodPlaceholders,
  expandCorePluginPlaceholders,
  hasTemplaterCommands,
  TooManyPlaceholdersError,
} from "../obsidian-markdown/template-placeholders.js"
import type {
  PeriodTemplateValues,
  TemplateValues,
} from "../obsidian-markdown/template-placeholders.js"
import { assertNoControlCharacters } from "../../utils/assert-no-control-characters.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { findDailyNoteTitle, mayBeDailyNotePath, readDailyNotesConfig } from "./daily-notes.js"
import type { DailyNotesConfig, DailyNotesEnvSettings } from "./daily-notes.js"
import { findPeriodTemplateValues, findPeriodUsingTemplate } from "./periodic-notes.js"
import { DEFAULT_TEMPLATE_FORMATS, readTemplateConfig } from "./template-config.js"
import { resolveVaultRelativePath, vaultFs } from "./vault-filesystem.js"

/** Thrown when a template cannot start the new note. */
export class UnusableTemplateError extends Error {
  constructor(params: { templatePath: string; reason: string; cause?: unknown }) {
    const { templatePath, reason, cause } = params
    super(`template "${templatePath}" cannot start a note: ${reason}`, { cause })
  }
}

/** The most a template and the note made from it may hold, which is as much as a
 *  client can write in one request. */
const MAX_TEXT_BYTES = 5 * 1024 * 1024

const TEMPLATER_ADVISORY =
  "The template's Templater commands (<% %>) were written as they are, because the server does not run them. Replace them in the new note."

/** Reads the template note. When it does not exist, the error names the
 *  vault's template folder, because the caller cannot read that setting: every
 *  read refuses `.obsidian/`. */
const readTemplate = async (
  params: { vaultPath: string; templatePath: string; templateFolder: string },
  logger: Logger,
): Promise<string> => {
  const { vaultPath, templatePath, templateFolder } = params

  const templateText = await vaultFs.readNoteOrNull({ vaultPath, path: templatePath }, logger)

  if (templateText === null) {
    const folderHint = templateFolder ? ` (the vault's template folder is "${templateFolder}")` : ""
    throw new Error(`template not found: "${templatePath}"${folderHint}`)
  }
  return templateText
}

/** The placeholder values for any note except a weekly, monthly, quarterly or yearly
 *  one, as Obsidian gives them:
 *  - An ordinary note gets its file name as the title, and the Templates plugin's
 *    date and time formats.
 *  - A daily note, made from the template in the daily note settings, keeps the
 *    folders of its date format in the title ("2026/05/2026-05-13"). It gets
 *    Obsidian's default formats, because the Daily notes plugin ignores the
 *    Templates plugin's.
 *  - `{{date}}` is always today, even in a daily note for another day. */
const buildCorePluginValues = (params: {
  dailyNotesConfig: DailyNotesConfig
  canonicalNotePath: string
  canonicalTemplatePath: string
  templateFormats: Pick<TemplateValues, "dateFormat" | "timeFormat">
}): TemplateValues => {
  const { dailyNotesConfig, canonicalNotePath, canonicalTemplatePath, templateFormats } = params
  const now = DateTime.now()
  const dailyNoteTitle = findDailyNoteTitle({
    dailyNotesConfig,
    canonicalNotePath,
    canonicalTemplatePath,
  })

  // Null means an ordinary note
  if (dailyNoteTitle !== null) {
    return { title: dailyNoteTitle, now, ...DEFAULT_TEMPLATE_FORMATS }
  }

  const { dateFormat, timeFormat } = templateFormats
  return { title: posix.basename(canonicalNotePath, ".md"), now, dateFormat, timeFormat }
}

/** What the placeholders of the template stand for in the new note. A `period` note
 *  is a week's, month's, quarter's or year's, and is filled in as the Periodic
 *  Notes plugin does it. A `corePlugin` note is any other, a daily note included,
 *  and is filled in as Obsidian's core Templates and Daily notes plugins do it. */
type PlaceholderValues =
  { kind: "period"; values: PeriodTemplateValues } | { kind: "corePlugin"; values: TemplateValues }

/** Finds what the template's placeholders stand for. A call with `periodStart`
 *  makes a period's note. Throws when the template starts a period's notes and the
 *  call names no first day, because today's date would stand in for the period's.
 *  A note at a daily note's path needs no first day, because daily notes can start
 *  from the same template. */
const resolvePlaceholderValues = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    canonicalTemplatePath: string
    periodStart: string | undefined
    dailyNotesEnvSettings: DailyNotesEnvSettings
    templateFormats: Pick<TemplateValues, "dateFormat" | "timeFormat">
  },
  logger: Logger,
): Promise<PlaceholderValues> => {
  const { vaultPath, canonicalNotePath, canonicalTemplatePath, periodStart } = params

  if (periodStart) {
    const values = await findPeriodTemplateValues(
      { vaultPath, canonicalNotePath, canonicalTemplatePath, periodStart },
      logger,
    )
    return { kind: "period", values }
  }

  const period = await findPeriodUsingTemplate({ vaultPath, canonicalTemplatePath }, logger)
  const dailyNotesConfig = await readDailyNotesConfig(
    { vaultPath, envSettings: params.dailyNotesEnvSettings },
    logger,
  )

  if (period && !mayBeDailyNotePath({ dailyNotesConfig, canonicalNotePath })) {
    throw new Error(
      `"${canonicalTemplatePath}" is the template of the ${period} notes, so it needs the first day of the note's period`,
    )
  }

  const values = buildCorePluginValues({
    dailyNotesConfig,
    canonicalNotePath,
    canonicalTemplatePath,
    templateFormats: params.templateFormats,
  })
  return { kind: "corePlugin", values }
}

const fillInPlaceholders = (params: {
  templateText: string
  placeholderValues: PlaceholderValues
}): string => {
  const { templateText, placeholderValues } = params

  if (placeholderValues.kind === "period") {
    return expandPeriodPlaceholders({ templateText, values: placeholderValues.values })
  }
  return expandCorePluginPlaceholders({ templateText, values: placeholderValues.values })
}

/** Puts the body below the filled-in template's text, and the properties into the
 *  template's own properties block. With no properties to add, the template's text
 *  stays as written, apart from a line break added at its end when it has none.
 *  Throws when the note would open with `---` lines that hold something other than
 *  properties, because the server could not edit such a note afterwards. */
const addPropertiesAndBody = (params: {
  templateText: string
  properties: Record<string, unknown>
  body: string
}): string => {
  const { templateText, properties, body } = params
  const templateNeedsLineBreak = Boolean(templateText) && !templateText.endsWith("\n")
  const templateWithBody = `${templateText}${templateNeedsLineBreak ? "\n" : ""}${body}`
  const hasPropertiesToAdd = Object.keys(properties).length > 0

  if (!hasPropertiesToAdd) {
    // Called for its check of the opening `---` lines, and for the line break it
    // adds at the end. writeNote makes the same check, but only after it has
    // created the note's folders, and its error does not name the template.
    return joinNoteKeepingBlock({ textBeforeBody: "", body: templateWithBody })
  }

  // The properties block is looked for in the joined text, not in the template,
  // because the body can complete one: when the template is empty, or opens with a
  // --- line that nothing closes.
  const { textBeforeBody: propertiesBlock, body: textBelowBlock } =
    splitNoteKeepingBlock(templateWithBody)
  const mergedPropertiesBlock = mergePropertiesIntoBlock({
    textBeforeBody: propertiesBlock,
    updates: properties,
  })
  return joinNoteKeepingBlock({ textBeforeBody: mergedPropertiesBlock, body: textBelowBlock })
}

/** Fills in the template's placeholders and adds the properties and body. An error
 *  that the template causes is thrown again as an UnusableTemplateError, which
 *  names the template. */
const composeNoteFromTemplate = (params: {
  templatePath: string
  templateText: string
  placeholderValues: PlaceholderValues
  properties: Record<string, unknown>
  body: string
}): string => {
  const { templatePath, templateText, placeholderValues, properties, body } = params

  try {
    return addPropertiesAndBody({
      templateText: fillInPlaceholders({ templateText, placeholderValues }),
      properties,
      body,
    })
  } catch (error) {
    // The template has both `Tags` and `tags`, for example, and the caller sent
    // only one of them. It can still start this note: this error tells the caller
    // to send both.
    const isTwoSpellingsError =
      error instanceof UnsupportedPropertiesBlockError && error.kind === "two-spellings"

    if (isTwoSpellingsError) throw error

    // The client's advice for the two block errors is to repair the note that holds
    // the block (describeToolErrorRemedy). Here that note is the user's template,
    // which must stay as it is, so these errors are not passed on.
    const isTemplateError =
      error instanceof UnsupportedPropertiesBlockError ||
      error instanceof UnkeepableOpeningBlockError ||
      error instanceof TooManyPlaceholdersError

    if (!isTemplateError) throw error
    throw new UnusableTemplateError({ templatePath, reason: error.message, cause: error })
  }
}

/** Creates a note from a template note, its placeholders filled in.
 *  - An existing note is always refused.
 *  - A property in `properties` wins over one in `newNoteProperties`, the server's
 *    defaults, which wins over the template's. Null leaves a property out, even one
 *    the template sets.
 *  - `advisories` adds a sentence about Templater commands to the ones a
 *    write gives. */
const createNote = async (
  params: {
    vaultPath: string
    path: string
    templatePath: string
    body: string
    properties?: Record<string, unknown> | undefined
    newNoteProperties?: Record<string, unknown> | undefined
    /** The first day of the period the note is for, in YYYY-MM-DD form, when the
     *  template is a period's in the Periodic Notes plugin. */
    periodStart?: string | undefined
    dailyNotesEnvSettings: DailyNotesEnvSettings
    windowsBindMount: boolean
  },
  logger: Logger,
): Promise<{ advisories: string[] }> => {
  const {
    vaultPath,
    path,
    templatePath,
    body,
    properties,
    newNoteProperties,
    periodStart,
    dailyNotesEnvSettings,
    windowsBindMount,
  } = params
  assertPathHasExtension(path, ".md")
  assertNoControlCharacters(body, "body")

  const canonicalTemplatePath = resolveVaultRelativePath({ vaultPath, notePath: templatePath })
  const templateConfig = await readTemplateConfig({ vaultPath }, logger)
  const templateText = await readTemplate(
    {
      vaultPath,
      templatePath: canonicalTemplatePath,
      templateFolder: templateConfig.folder,
    },
    logger,
  )

  // Checked before any other work on the text, because filling it in and reading
  // its properties take many times its size in memory
  if (Buffer.byteLength(templateText) > MAX_TEXT_BYTES) {
    throw new UnusableTemplateError({
      templatePath: canonicalTemplatePath,
      reason: "it is over 5 MB",
    })
  }

  // writeNote checks the joined text and would name the body for a character
  // that the template holds
  assertNoControlCharacters(templateText, `template "${canonicalTemplatePath}"`)

  const placeholderValues = await resolvePlaceholderValues(
    {
      vaultPath,
      canonicalNotePath: resolveVaultRelativePath({ vaultPath, notePath: path }),
      canonicalTemplatePath,
      periodStart,
      dailyNotesEnvSettings,
      templateFormats: templateConfig,
    },
    logger,
  )
  const noteText = composeNoteFromTemplate({
    templatePath: canonicalTemplatePath,
    templateText,
    placeholderValues,
    properties: { ...newNoteProperties, ...properties },
    body,
  })

  // Limits what one call can write. Titles, merged properties and the body can make
  // the note far larger than its template.
  if (Buffer.byteLength(noteText) > MAX_TEXT_BYTES) {
    throw new UnusableTemplateError({
      templatePath: canonicalTemplatePath,
      reason: "the new note would be over 5 MB",
    })
  }

  const { advisories } = await vaultFs.writeNote(
    { vaultPath, path, body: noteText, overwrite: false, windowsBindMount },
    logger,
  )

  return {
    advisories: hasTemplaterCommands(templateText)
      ? [...advisories, TEMPLATER_ADVISORY]
      : advisories,
  }
}

export const noteTemplates = { createNote }
