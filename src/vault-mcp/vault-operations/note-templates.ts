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
  expandTemplatePlaceholders,
  hasTemplaterCommands,
  TooManyPlaceholdersError,
} from "../obsidian-markdown/template-placeholders.js"
import type { TemplateValues } from "../obsidian-markdown/template-placeholders.js"
import { assertNoControlCharacters } from "../../utils/assert-no-control-characters.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { findDailyNoteTitle } from "./daily-notes.js"
import type { DailyNotesEnvSettings } from "./daily-notes.js"
import { DEFAULT_TEMPLATE_FORMATS, readTemplateConfig } from "./template-config.js"
import { NoteNotFoundError, resolveVaultRelativePath, vaultFs } from "./vault-filesystem.js"

const TEMPLATER_ADVISORY =
  "The template's Templater commands (<% %>) were written as they are, because the server does not run them. Replace them in the new note."

/** Reads the template note. When it does not exist, the error names the
 *  vault's template folder, which no tool can look up. */
const readTemplate = async (
  params: { vaultPath: string; templatePath: string; templateFolder: string },
  logger: Logger,
): Promise<string> => {
  const { vaultPath, templatePath, templateFolder } = params

  try {
    return await vaultFs.readNote({ vaultPath, path: templatePath }, logger)
  } catch (error) {
    if (!(error instanceof NoteNotFoundError)) throw error

    const folderHint = templateFolder ? ` (the vault's template folder is "${templateFolder}")` : ""
    throw new Error(`template not found: "${templatePath}"${folderHint}`, { cause: error })
  }
}

/** The placeholder values for the new note. A daily note made from the daily
 *  template takes its title and formats from Obsidian's Daily notes plugin,
 *  which ignores the Templates plugin's formats. */
const resolveTemplateValues = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    canonicalTemplatePath: string
    dailyNotesEnvSettings: DailyNotesEnvSettings
    templateFormats: Pick<TemplateValues, "dateFormat" | "timeFormat">
  },
  logger: Logger,
): Promise<TemplateValues> => {
  const {
    vaultPath,
    canonicalNotePath,
    canonicalTemplatePath,
    dailyNotesEnvSettings,
    templateFormats,
  } = params
  const now = DateTime.now()
  const dailyNoteTitle = await findDailyNoteTitle(
    {
      vaultPath,
      canonicalNotePath,
      canonicalTemplatePath,
      envSettings: dailyNotesEnvSettings,
    },
    logger,
  )

  if (dailyNoteTitle !== null) {
    return { title: dailyNoteTitle, now, ...DEFAULT_TEMPLATE_FORMATS }
  }

  const { dateFormat, timeFormat } = templateFormats
  return { title: posix.basename(canonicalNotePath, ".md"), now, dateFormat, timeFormat }
}

/** Puts the properties into the filled-in template's own block, and the body
 *  below its text. With no properties to add, the template's text keeps its
 *  bytes. Throws when the note would open with a block the server cannot keep. */
const composeNoteText = (params: {
  templateText: string
  properties: Record<string, unknown>
  body: string
}): string => {
  const { templateText, properties, body } = params
  const needsLineBreak = Boolean(body) && Boolean(templateText) && !templateText.endsWith("\n")
  const separator = needsLineBreak ? "\n" : ""
  const textWithBody = `${templateText}${separator}${body}`

  if (Object.keys(properties).length === 0) {
    return joinNoteKeepingBlock({ textBeforeBody: "", body: textWithBody })
  }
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
  templateValues: TemplateValues
  properties: Record<string, unknown>
  body: string
}): string => {
  const { templatePath, templateText, templateValues, properties, body } = params

  try {
    return composeNoteText({
      templateText: expandTemplatePlaceholders(templateText, templateValues),
      properties,
      body,
    })
  } catch (error) {
    // The tool layer's remedies for the two block errors repair the note that
    // holds the block, which here is the user's template, so the error is
    // replaced.
    const isTemplateError =
      error instanceof UnsupportedPropertiesBlockError ||
      error instanceof UnkeepableOpeningBlockError ||
      error instanceof TooManyPlaceholdersError

    if (!isTemplateError) throw error
    throw new Error(
      `template "${templatePath}" cannot start a note: ${error.message}. Write the note with body and properties instead, and leave the template as it is.`,
      { cause: error },
    )
  }
}

/** Creates a note from a template note, its placeholders filled in.
 *  - An existing note is always refused.
 *  - A caller's property wins over a new-note default, which wins over the
 *    template's. Null leaves a property out.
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

  // writeNote checks the joined text and would name the body for a character
  // that the template holds
  assertNoControlCharacters(templateText, `template "${templatePath}"`)

  const templateValues = await resolveTemplateValues(
    {
      vaultPath,
      canonicalNotePath: resolveVaultRelativePath({ vaultPath, notePath: path }),
      canonicalTemplatePath: templatePath,
      dailyNotesEnvSettings,
      templateFormats: templateConfig,
    },
    logger,
  )
  const noteText = composeNoteFromTemplate({
    templatePath,
    templateText,
    templateValues,
    properties: { ...newNoteProperties, ...properties },
    body,
  })
  const { advisories } = await vaultFs.writeNote(
    { vaultPath, path, body: noteText, overwrite: false, windowsBindMount },
    logger,
  )
  logger.info("created note from template", { path, template: templatePath })

  return {
    advisories: hasTemplaterCommands(templateText)
      ? [...advisories, TEMPLATER_ADVISORY]
      : advisories,
  }
}

export const noteTemplates = { createNote }
