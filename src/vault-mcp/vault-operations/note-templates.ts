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
  expandTemplatePlaceholders,
  hasTemplaterCommands,
  TooManyPlaceholdersError,
} from "../obsidian-markdown/template-placeholders.js"
import type { TemplateValues } from "../obsidian-markdown/template-placeholders.js"
import { assertNoControlCharacters } from "../../utils/assert-no-control-characters.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { findDailyNoteTitle, isDailyNotePath, readDailyNotesConfig } from "./daily-notes.js"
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

/** The placeholder values for a note made without a period's first day. A daily
 *  note made from the daily template gets the title findDailyNoteTitle builds and
 *  Obsidian's default formats, because the Daily notes plugin ignores the
 *  Templates plugin's. `{{date}}` is today in a daily note for any day, as
 *  Obsidian writes it. */
const buildTemplateValues = (params: {
  dailyNotesConfig: DailyNotesConfig
  canonicalNotePath: string
  canonicalTemplatePath: string
  templateFormats: Pick<TemplateValues, "dateFormat" | "timeFormat">
}): TemplateValues => {
  const { dailyNotesConfig, canonicalNotePath, canonicalTemplatePath, templateFormats } = params
  const now = DateTime.now()
  const dailyNoteTitle = findDailyNoteTitle({
    config: dailyNotesConfig,
    canonicalNotePath,
    canonicalTemplatePath,
  })

  if (dailyNoteTitle !== null) {
    return { title: dailyNoteTitle, now, ...DEFAULT_TEMPLATE_FORMATS }
  }

  const { dateFormat, timeFormat } = templateFormats
  return { title: posix.basename(canonicalNotePath, ".md"), now, dateFormat, timeFormat }
}

/** Fills in the template for the new note: with `periodStart`, as the Periodic
 *  Notes plugin fills in a period's note, otherwise as Obsidian does. Throws when
 *  the template starts a period's notes and the call names no first day, because
 *  today's date would stand in for the period's. A note at a daily note's path
 *  needs none, because daily notes can start from the same template. */
const createPlaceholderFiller = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    canonicalTemplatePath: string
    periodStart: string | undefined
    dailyNotesEnvSettings: DailyNotesEnvSettings
    templateFormats: Pick<TemplateValues, "dateFormat" | "timeFormat">
  },
  logger: Logger,
): Promise<(templateText: string) => string> => {
  const {
    vaultPath,
    canonicalNotePath,
    canonicalTemplatePath,
    periodStart,
    dailyNotesEnvSettings,
    templateFormats,
  } = params

  if (periodStart) {
    const periodValues = await findPeriodTemplateValues(
      { vaultPath, canonicalNotePath, canonicalTemplatePath, periodStart },
      logger,
    )
    return (templateText) => expandPeriodPlaceholders(templateText, periodValues)
  }

  const period = await findPeriodUsingTemplate({ vaultPath, canonicalTemplatePath }, logger)
  const dailyNotesConfig = await readDailyNotesConfig(
    { vaultPath, envSettings: dailyNotesEnvSettings },
    logger,
  )

  if (period && !isDailyNotePath({ config: dailyNotesConfig, canonicalNotePath })) {
    throw new Error(
      `"${canonicalTemplatePath}" is the template of the ${period} notes, so it needs the first day of the note's period`,
    )
  }

  const templateValues = buildTemplateValues({
    dailyNotesConfig,
    canonicalNotePath,
    canonicalTemplatePath,
    templateFormats,
  })
  return (templateText) => expandTemplatePlaceholders(templateText, templateValues)
}

/** Puts the properties into the filled-in template's own block, and the body
 *  below its text. With no properties to add, the text stays as written, apart
 *  from a line break added at its end when it has none. Throws when the note would
 *  open with a block the server cannot keep. */
const composeNoteText = (params: {
  templateText: string
  properties: Record<string, unknown>
  body: string
}): string => {
  const { templateText, properties, body } = params
  const needsLineBreak = Boolean(templateText) && !templateText.endsWith("\n")
  const separator = needsLineBreak ? "\n" : ""
  const textWithBody = `${templateText}${separator}${body}`

  if (Object.keys(properties).length === 0) {
    // writeNote refuses such a block too, but only after it has created the
    // note's folders, and its error does not name the template.
    return joinNoteKeepingBlock({ textBeforeBody: "", body: textWithBody })
  }

  // Split after the join, because the body can complete a properties block:
  // when the template is empty, or opens with a --- line that nothing closes.
  const note = splitNoteKeepingBlock(textWithBody)
  return joinNoteKeepingBlock({
    textBeforeBody: mergePropertiesIntoBlock({
      textBeforeBody: note.textBeforeBody,
      updates: properties,
    }),
    body: note.body,
  })
}

/** Composes the new note's text from the template note's. When the template
 *  cannot start a note, the error names it. */
const composeNoteFromTemplate = (params: {
  templatePath: string
  templateText: string
  fillInPlaceholders: (templateText: string) => string
  properties: Record<string, unknown>
  body: string
}): string => {
  const { templatePath, templateText, fillInPlaceholders, properties, body } = params

  try {
    return composeNoteText({
      templateText: fillInPlaceholders(templateText),
      properties,
      body,
    })
  } catch (error) {
    // The template can start this note. The call only has to name every spelling
    // of the property, and the tool layer's step for this error says so.
    const isUnclearSpelling =
      error instanceof UnsupportedPropertiesBlockError && error.kind === "two-spellings"

    if (isUnclearSpelling) throw error

    // For the two block errors, the tool layer adds steps that repair the note
    // holding the block (describeToolErrorRemedy). Here that note is the user's
    // template, so an error with its own remedy replaces them.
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
 *  - A caller's property wins over a new-note default, which wins over the
 *    template's. Null leaves a property out, even one the template
 *    sets.
 *  - `advisories` adds a sentence about Templater commands to the ones a
 *    write gives. */
const createNote = async (
  params: {
    vaultPath: string
    path: string
    template: string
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
    template,
    body,
    properties,
    newNoteProperties,
    periodStart,
    dailyNotesEnvSettings,
    windowsBindMount,
  } = params
  assertPathHasExtension(path, ".md")
  assertNoControlCharacters(body, "body")

  const templatePath = resolveVaultRelativePath({ vaultPath, notePath: template })
  const templateConfig = await readTemplateConfig(vaultPath, logger)
  const templateText = await readTemplate(
    { vaultPath, templatePath, templateFolder: templateConfig.folder },
    logger,
  )

  // Checked before any other work on the text, because filling it in and reading
  // its properties take many times its size in memory
  if (Buffer.byteLength(templateText) > MAX_TEXT_BYTES) {
    throw new UnusableTemplateError({ templatePath, reason: "it is over 5 MB" })
  }

  // writeNote checks the joined text and would name the body for a character
  // that the template holds
  assertNoControlCharacters(templateText, `template "${templatePath}"`)

  const fillInPlaceholders = await createPlaceholderFiller(
    {
      vaultPath,
      canonicalNotePath: resolveVaultRelativePath({ vaultPath, notePath: path }),
      canonicalTemplatePath: templatePath,
      periodStart,
      dailyNotesEnvSettings,
      templateFormats: templateConfig,
    },
    logger,
  )
  const noteText = composeNoteFromTemplate({
    templatePath,
    templateText,
    fillInPlaceholders,
    properties: { ...newNoteProperties, ...properties },
    body,
  })

  // Titles, merged properties and the body can make the note far larger than its
  // template, so a short call could write that much again each time
  if (Buffer.byteLength(noteText) > MAX_TEXT_BYTES) {
    throw new UnusableTemplateError({
      templatePath,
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
