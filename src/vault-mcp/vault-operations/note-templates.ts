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
import { DEFAULT_TEMPLATE_FORMATS, readTemplateConfig } from "./template-config.js"
import { NoteNotFoundError, resolveVaultRelativePath, vaultFs } from "./vault-filesystem.js"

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

  try {
    return await vaultFs.readNote({ vaultPath, path: templatePath }, logger)
  } catch (error) {
    if (!(error instanceof NoteNotFoundError)) throw error

    const folderHint = templateFolder ? ` (the vault's template folder is "${templateFolder}")` : ""
    throw new Error(`template not found: "${templatePath}"${folderHint}`, { cause: error })
  }
}

/** The placeholder values for the new note. A daily note made from the daily
 *  template gets the title findDailyNoteTitle builds and Obsidian's default
 *  formats, because the Daily notes plugin ignores the Templates plugin's.
 *  `{{date}}` is today in a daily note for any day, as Obsidian writes it. */
const resolveTemplateValues = async (
  params: {
    vaultPath: string
    canonicalNotePath: string
    canonicalTemplatePath: string
    dailyNotesFolder: string | undefined
    templateFormats: Pick<TemplateValues, "dateFormat" | "timeFormat">
  },
  logger: Logger,
): Promise<TemplateValues> => {
  const { vaultPath, canonicalNotePath, canonicalTemplatePath, dailyNotesFolder, templateFormats } =
    params
  const now = DateTime.now()
  const dailyNoteTitle = await findDailyNoteTitle(
    {
      vaultPath,
      canonicalNotePath,
      canonicalTemplatePath,
      dailyNotesFolder,
    },
    logger,
  )

  if (dailyNoteTitle !== null) {
    return { title: dailyNoteTitle, now, ...DEFAULT_TEMPLATE_FORMATS }
  }

  const { dateFormat, timeFormat } = templateFormats
  return { title: posix.basename(canonicalNotePath, ".md"), now, dateFormat, timeFormat }
}

/** Puts the body below the filled-in template's text, and the properties into the
 *  template's own properties block. With no properties to add, the template's text
 *  stays as written, apart from a line break added at its end when it has none.
 *  Throws when the note would open with a block the server cannot keep. */
const composeNoteText = (params: {
  templateText: string
  properties: Record<string, unknown>
  body: string
}): string => {
  const { templateText, properties, body } = params
  const bodyNeedsNewLine = Boolean(templateText) && !templateText.endsWith("\n")
  const templateWithBody = `${templateText}${bodyNeedsNewLine ? "\n" : ""}${body}`
  const hasPropertiesToAdd = Object.keys(properties).length > 0

  if (!hasPropertiesToAdd) {
    // Gives the text back unchanged, or throws for a block the server cannot keep.
    // writeNote refuses such a block too, but only after it has created the
    // note's folders, and its error does not name the template.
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
      templateText: expandTemplatePlaceholders({ templateText, values: templateValues }),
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
    /** The DAILY_NOTES_FOLDER setting, when it is set. */
    dailyNotesFolder: string | undefined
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
    dailyNotesFolder,
    windowsBindMount,
  } = params
  assertPathHasExtension(path, ".md")
  assertNoControlCharacters(body, "body")

  const templatePath = resolveVaultRelativePath({ vaultPath, notePath: template })
  const templateConfig = await readTemplateConfig({ vaultPath }, logger)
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

  const templateValues = await resolveTemplateValues(
    {
      vaultPath,
      canonicalNotePath: resolveVaultRelativePath({ vaultPath, notePath: path }),
      canonicalTemplatePath: templatePath,
      dailyNotesFolder,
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
