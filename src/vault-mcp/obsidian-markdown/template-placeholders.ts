/** Fills in the placeholders of a template note as Obsidian's Templates and
 *  Daily notes plugins do, and tells whether it holds Templater commands,
 *  which the server never runs. */

import type { DateTime } from "luxon"
import { formatObsidianDate } from "./moment-format.js"

/** What a template's placeholders stand for in one new note. */
export type TemplateValues = Readonly<{
  title: string
  now: DateTime
  /** The format of a `{{date}}` that names none, in Obsidian's date tokens. */
  dateFormat: string
  /** The format of a `{{time}}` that names none, in Obsidian's date tokens. */
  timeFormat: string
}>

/** Matches `{{title}}`, `{{date}}`, `{{time}}`, and a date or time with its own
 *  format (`{{date:YYYY}}`), in any letter case.
 *  - Obsidian leaves a placeholder with spaces around the name as text, so this
 *    does too.
 *  - A format over 100 characters stays as text, which keeps the search linear on
 *    a line of placeholders that never close. The longest format in 248 public
 *    templates has 21. */
const PLACEHOLDER_RE = /\{\{(?:title|(date|time)(?::(.{0,100}?))?)\}\}/gi

/** Bounds how far a small template can grow. The most placeholders in 248 public
 *  templates is 8. */
const MAX_PLACEHOLDERS = 1_000

/** Thrown for a template with more than MAX_PLACEHOLDERS placeholders. */
export class TooManyPlaceholdersError extends Error {}

/** The text one placeholder stands for.
 *  - `dateOrTime` is the word in `{{date}}` or `{{time}}`, and undefined for
 *    `{{title}}`.
 *  - `placeholderFormat` is what follows the colon in `{{date:YYYY}}`, if any. */
const resolvePlaceholder = (params: {
  dateOrTime: string | undefined
  placeholderFormat: string | undefined
  values: TemplateValues
}): string => {
  const { dateOrTime, placeholderFormat, values } = params

  if (!dateOrTime) return values.title

  const defaultFormat = dateOrTime.toLowerCase() === "date" ? values.dateFormat : values.timeFormat
  return formatObsidianDate({
    dateTime: values.now,
    // `{{date:}}` has an empty format, which means the default one
    momentFormat: placeholderFormat || defaultFormat,
  })
}

/** Replaces every placeholder in one pass, so a title that itself reads
 *  `{{date}}` stays as it is. A date placeholder anywhere counts, the
 *  properties block and code included, as in Obsidian. Throws
 *  TooManyPlaceholdersError past the limit. */
export const expandTemplatePlaceholders = (params: {
  templateText: string
  values: TemplateValues
}): string => {
  const { templateText, values } = params
  const placeholderCount = templateText.match(PLACEHOLDER_RE)?.length ?? 0

  if (placeholderCount > MAX_PLACEHOLDERS) {
    throw new TooManyPlaceholdersError(`more than ${MAX_PLACEHOLDERS} placeholders`)
  }

  return templateText.replace(
    PLACEHOLDER_RE,
    // String.replace passes the match, then the two groups of PLACEHOLDER_RE
    (_placeholder, dateOrTime: string | undefined, placeholderFormat: string | undefined) => {
      return resolvePlaceholder({ dateOrTime, placeholderFormat, values })
    },
  )
}

/** Whether the text holds a command of the Templater plugin (`<% … %>`). */
export const hasTemplaterCommands = (text: string): boolean => {
  const openingIndex = text.indexOf("<%")

  return openingIndex !== -1 && text.includes("%>", openingIndex)
}
