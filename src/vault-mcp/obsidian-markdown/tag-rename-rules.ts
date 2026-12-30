/** What renaming a tag changes in one note, by the rules Obsidian 1.16.2's Tags
 *  view follows. They were recorded by running the app, never by reading its
 *  code. */

import { applyTextEdits } from "../../utils/apply-text-edits.js"
import type { BodyTag } from "./body-tags.js"
import { splitNoteKeepingBlock, splitPropertiesBlock } from "./frontmatter.js"
import { mergePropertiesWithoutRewritingBlock } from "./properties-block-edits.js"
import {
  extractTagName,
  findTagsKey,
  foldTag,
  isObsidianTagName,
  removeLeadingHash,
} from "./tags.js"

// ── Names ───────────────────────────────────────────────────────

/** A tag's old and new names, both without the `#`. */
export type TagRename = Readonly<{ from: string; to: string }>

/** The most characters a rename takes in either name. The new name is written once
 *  for each occurrence, so without a limit one call could make a note of any
 *  size. The old name is searched for in every note, and a name of millions of
 *  characters would keep the server busy for seconds. A tag someone chose is far
 *  shorter. Only text typed right after a `#` with no space in it, such as a
 *  Chinese paragraph, makes a longer one, and that tag can be changed in its own
 *  note. */
const MAX_TAG_NAME_LENGTH = 200

/** Whether a tag is `parentTag` or nested under it, in any letter case.
 *  NESTED_TAG_PREDICATE_SQL in search-helpers.ts is the same rule in SQL. */
export const isSameOrNestedTag = (params: { tag: string; parentTag: string }): boolean => {
  const foldedTag = foldTag(params.tag)
  const foldedParentTag = foldTag(params.parentTag)
  return foldedTag === foldedParentTag || foldedTag.startsWith(`${foldedParentTag}/`)
}

/** Reads the two names a caller gives, with or without the `#`. Refuses the names
 *  Obsidian refuses, and any longer than MAX_TAG_NAME_LENGTH. */
export const parseTagRename = (names: { from: string; to: string }): TagRename => {
  // As in a note, one `/` at the end is no part of the old name
  const from = extractTagName(names.from)
  const to = removeLeadingHash(names.to)

  // The message leaves the name out, because it can be megabytes long
  if (from.length > MAX_TAG_NAME_LENGTH) {
    throw new Error(`invalid tag name: it is longer than ${MAX_TAG_NAME_LENGTH} characters`)
  }

  if (to.length > MAX_TAG_NAME_LENGTH) {
    throw new Error(`invalid new tag name: it is longer than ${MAX_TAG_NAME_LENGTH} characters`)
  }

  if (!isObsidianTagName(from)) {
    throw new Error(
      `invalid tag name "${names.from.trim()}": a tag name has no spaces, no punctuation but _ - and /, and at least one character that is not a digit`,
    )
  }

  // Obsidian reads `a//b` in a note as a tag, so only the new name is refused
  const hasEmptyLevel = to.split("/").includes("")

  if (!isObsidianTagName(to) || hasEmptyLevel) {
    throw new Error(
      `invalid new tag name "${names.to}": a tag name has no spaces, no punctuation but _ - and /, at least one character that is not a digit, and text on both sides of each /`,
    )
  }

  const movesInsideItself =
    isSameOrNestedTag({ tag: to, parentTag: from }) && foldTag(to) !== foldTag(from)

  if (movesInsideItself) throw new Error(`cannot move tag "${from}" inside itself: "${to}"`)
  return { from, to }
}

/** The new name of `from` or of a tag nested under it, whose nested part keeps
 *  its own letters; undefined for any other tag. */
const getNewTagName = (tag: string, rename: TagRename): string | undefined => {
  if (!isSameOrNestedTag({ tag, parentTag: rename.from })) return undefined

  // Cut by levels, because a letter such as `İ` is longer in lowercase, so the
  // two spellings of the old name can differ in length
  const levelCount = rename.from.split("/").length
  const nestedLevels = tag.split("/").slice(levelCount)
  return [rename.to, ...nestedLevels].join("/")
}

/** Like getNewTagName, but undefined also for a tag that is already spelled the new
 *  way, so a returned name always differs from the tag. */
export const getNewTagNameIfChanged = (tag: string, rename: TagRename): string | undefined => {
  const newName = getNewTagName(tag, rename)
  return newName === tag ? undefined : newName
}

// ── The tags property ───────────────────────────────────────────

/** An entry of a `tags` value with its tag renamed, or undefined when it is not
 *  text, not a tag, or another tag. A `#` before the name and a `/` after it
 *  stay. Spaces around the entry are dropped. */
const getRenamedTagEntry = (entry: unknown, rename: TagRename): string | undefined => {
  if (typeof entry !== "string") return undefined
  const name = extractTagName(entry)

  if (!isObsidianTagName(name)) return undefined
  const newName = getNewTagName(name, rename)

  if (!newName) return undefined
  const trimmedEntry = entry.trim()
  const leadingHash = trimmedEntry.startsWith("#") ? "#" : ""
  const trailingSlash = trimmedEntry.endsWith("/") ? "/" : ""
  return `${leadingHash}${newName}${trailingSlash}`
}

/** Folds an entry so that two entries Obsidian treats as duplicates give the same
 *  text. A `/` at the end stays, because Obsidian keeps both `work` and `work/` in
 *  a list, though it reads them as one tag. */
const foldTagEntry = (entry: string): string => foldTag(removeLeadingHash(entry.trim()))

/** A `tags` list with its tags renamed. A renamed entry is left out when the new
 *  list already has that tag, from another entry or from an earlier renamed one.
 *  Entries of other tags all stay, duplicates too. */
const renameTagsInList = (entries: ReadonlyArray<unknown>, rename: TagRename): unknown[] => {
  const textEntriesOfOtherTags = entries
    .filter((entry) => typeof entry === "string")
    .filter((entry) => !getRenamedTagEntry(entry, rename))
  // Grows with each renamed entry the new list takes
  const tagsInNewList = new Set(textEntriesOfOtherTags.map(foldTagEntry))

  const newList: unknown[] = []
  for (const entry of entries) {
    const renamedEntry = getRenamedTagEntry(entry, rename)

    if (!renamedEntry) {
      newList.push(entry)
      continue
    }
    const foldedEntry = foldTagEntry(renamedEntry)

    if (tagsInNewList.has(foldedEntry)) continue
    tagsInNewList.add(foldedEntry)
    newList.push(renamedEntry)
  }
  return newList
}

/** A `tags` value with its tags renamed, and how many of its entries changed, with
 *  those left out as duplicates. A value with no such entry is returned as it is. */
const renameTagsValue = (
  value: unknown,
  rename: TagRename,
): { value: unknown; occurrences: number } => {
  const isChanged = (entry: unknown): boolean => {
    const renamedEntry = getRenamedTagEntry(entry, rename)

    if (typeof entry !== "string" || !renamedEntry) return false
    // Spaces around an entry are no reason to write a note that has the new name
    return renamedEntry !== entry.trim()
  }
  const entries: unknown[] = Array.isArray(value) ? value : [value]
  const occurrences = entries.filter(isChanged).length

  if (occurrences === 0) return { value, occurrences }
  if (Array.isArray(value)) return { value: renameTagsInList(value, rename), occurrences }
  return { value: getRenamedTagEntry(value, rename), occurrences }
}

// ── A whole note ────────────────────────────────────────────────

/** A rename that cannot be done in one note. The message is the reason alone,
 *  because a rename of many notes lists it beside the note's path. */
export class TagRenameError extends Error {}

/** Renames the tag in the `tags` property and returns the text before the body,
 *  or undefined when nothing in it changes. The value goes to the key Obsidian
 *  reads tags from, so a second `tags` key stays as it is. */
const renamePropertyTags = (params: {
  content: string
  properties: Readonly<Record<string, unknown>>
  rename: TagRename
}): { textBeforeBody: string; occurrences: number } | undefined => {
  const { content, properties, rename } = params
  const tagsKey = findTagsKey(properties)

  if (!tagsKey) return undefined
  const { value, occurrences } = renameTagsValue(properties[tagsKey], rename)

  if (occurrences === 0) return undefined
  const editedText = mergePropertiesWithoutRewritingBlock({
    textBeforeBody: splitNoteKeepingBlock(content).textBeforeBody,
    updates: { [tagsKey]: value },
  })

  // Refused, because writing the block again can lose a comment or change a number,
  // and nobody looks at each note of a rename to see it
  if (editedText === undefined) {
    throw new TagRenameError(
      "its properties block could only be written again whole, which can change its other properties",
    )
  }
  return { textBeforeBody: editedText, occurrences }
}

const renameBodyTags = (params: {
  body: string
  bodyTags: ReadonlyArray<BodyTag>
  rename: TagRename
}): { body: string; occurrences: number } => {
  const { body, bodyTags, rename } = params
  const changedTags = bodyTags.flatMap(({ name, nameStart }) => {
    const newName = getNewTagNameIfChanged(name, rename)
    return newName ? [{ name, nameStart, newName }] : []
  })
  // A guard against a parser defect, which no known note has: an edit at a wrong
  // place would change other text and leave the tag
  const everyTagIsAtItsPlace = changedTags.every(({ name, nameStart }) => {
    return body.startsWith(`#${name}`, nameStart - 1)
  })

  if (!everyTagIsAtItsPlace) {
    throw new TagRenameError("a tag was not found at its place in the text")
  }

  const edits = changedTags.map(({ name, nameStart, newName }) => {
    return { start: nameStart, end: nameStart + name.length, replacement: newName }
  })
  return { body: applyTextEdits(body, edits), occurrences: edits.length }
}

/**
 * Renames a tag and the tags nested under it in one note. `occurrences` counts
 * the places changed: 0 for a note without the tag, or one that spells it the
 * new way everywhere.
 * - `properties` are the note's properties. A block that is not valid YAML has none.
 * - `bodyTags` are the tags `locateBodyTags` finds in this note's body.
 * - All other text stays, line breaks included. Only a changed properties block
 *   loses a BOM and gets LF line breaks, as in every edit of a property.
 *
 * Throws `TagRenameError`, or the `UnsupportedPropertiesBlockError` of the
 * property's edit, for a note that cannot be changed without a risk to its other
 * text.
 */
export const renameTagInNote = (params: {
  content: string
  properties: Readonly<Record<string, unknown>>
  bodyTags: ReadonlyArray<BodyTag>
  rename: TagRename
}): { content: string; occurrences: number } => {
  const { content, properties, bodyTags, rename } = params
  // splitPropertiesBlock keeps the body's bytes, so `content` ends with the body
  const { body } = splitPropertiesBlock(content)
  const textBeforeBodyAsWritten = content.slice(0, content.length - body.length)

  const renamedProperties = renamePropertyTags({ content, properties, rename })
  const renamedBody = renameBodyTags({ body, bodyTags, rename })
  return {
    content: `${renamedProperties?.textBeforeBody ?? textBeforeBodyAsWritten}${renamedBody.body}`,
    occurrences: (renamedProperties?.occurrences ?? 0) + renamedBody.occurrences,
  }
}
