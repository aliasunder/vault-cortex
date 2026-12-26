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

/** Matches a line up to its last `}}`. */
const LINE_TO_LAST_CLOSING_BRACES_RE = /^.*\}\}/gm

/** Matches `{{title}}`, `{{date}}`, `{{time}}`, and a date or time with its own
 *  format (`{{date:YYYY}}`), in any letter case. Obsidian leaves a placeholder
 *  with spaces around the name as text, so this does too. */
const PLACEHOLDER_RE = /\{\{(?:title|(date|time)(?::(.*?))?)\}\}/gi

/** Replaces every placeholder in one pass, so a title that itself reads
 *  `{{date}}` stays as it is. A date placeholder anywhere counts, the
 *  properties block and code included, as in Obsidian. */
export const expandTemplatePlaceholders = (
  templateText: string,
  values: TemplateValues,
): string => {
  const expandPlaceholder = (
    _placeholder: string,
    dateOrTime: string | undefined,
    ownFormat: string | undefined,
  ): string => {
    if (!dateOrTime) return values.title

    const defaultFormat =
      dateOrTime.toLowerCase() === "date" ? values.dateFormat : values.timeFormat
    // `{{date:}}` has an empty format, which means the default one
    return formatObsidianDate(values.now, ownFormat || defaultFormat)
  }

  // Past a line's last "}}" no placeholder can close. Searching there would
  // scan to the line's end from every "{{date:", which is quadratic.
  return templateText.replace(LINE_TO_LAST_CLOSING_BRACES_RE, (lineStart) => {
    return lineStart.replace(PLACEHOLDER_RE, expandPlaceholder)
  })
}

/** Whether the text holds a command of the Templater plugin (`<% … %>`). */
export const hasTemplaterCommands = (text: string): boolean => {
  const openingIndex = text.indexOf("<%")

  return openingIndex !== -1 && text.includes("%>", openingIndex)
}
