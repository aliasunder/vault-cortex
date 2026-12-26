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
 *  - A format over 100 characters stays as text. Moment keeps every format it has
 *    written for the life of the process, and the longest one in 248 public
 *    templates has 21. The limit also keeps the search linear on a line of
 *    placeholders that never close. */
const PLACEHOLDER_RE = /\{\{(?:title|(date|time)(?::(.{0,100}?))?)\}\}/gi

/** Bounds how far a small template can grow, and how many new formats it can
 *  leave in Moment's memory. The most placeholders in 248 public templates is 8. */
const MAX_PLACEHOLDERS = 1_000

/** Thrown for a template with more than MAX_PLACEHOLDERS placeholders. */
export class TooManyPlaceholdersError extends Error {}

/** Replaces every placeholder in one pass, so a title that itself reads
 *  `{{date}}` stays as it is. A date placeholder anywhere counts, the
 *  properties block and code included, as in Obsidian. Throws
 *  TooManyPlaceholdersError past the limit. */
export const expandTemplatePlaceholders = (
  templateText: string,
  values: TemplateValues,
): string => {
  // replace() calls the function once per placeholder, in order
  let placeholderCount = 0
  const expandPlaceholder = (
    _placeholder: string,
    dateOrTime: string | undefined,
    ownFormat: string | undefined,
  ): string => {
    placeholderCount += 1

    if (placeholderCount > MAX_PLACEHOLDERS) {
      throw new TooManyPlaceholdersError(`it holds more than ${MAX_PLACEHOLDERS} placeholders`)
    }
    if (!dateOrTime) return values.title

    const defaultFormat =
      dateOrTime.toLowerCase() === "date" ? values.dateFormat : values.timeFormat
    // `{{date:}}` has an empty format, which means the default one
    return formatObsidianDate(values.now, ownFormat || defaultFormat)
  }

  return templateText.replace(PLACEHOLDER_RE, expandPlaceholder)
}

/** Whether the text holds a command of the Templater plugin (`<% … %>`). */
export const hasTemplaterCommands = (text: string): boolean => {
  const openingIndex = text.indexOf("<%")

  return openingIndex !== -1 && text.includes("%>", openingIndex)
}
