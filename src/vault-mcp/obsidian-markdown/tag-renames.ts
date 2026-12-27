/** What renaming a tag changes in one note, by the rules Obsidian 1.16.2's Tags
 *  view follows. They were recorded by running the app, never by reading its
 *  code. */

import { applyTextEdits } from "../../utils/apply-text-edits.js"
import type { BodyTag } from "./body-tags.js"
import {
  splitNoteKeepingBlock,
  splitPropertiesBlock,
  UnsupportedPropertiesBlockError,
} from "./frontmatter.js"
import { mergePropertiesInPlace } from "./properties-block-edits.js"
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
const renameTagName = (tag: string, rename: TagRename): string | undefined => {
  if (!isSameOrNestedTag({ tag, parentTag: rename.from })) return undefined

  // Cut by levels, because a letter such as `İ` is longer in lowercase, so the
  // two spellings of the old name can differ in length
  const levelCount = rename.from.split("/").length
  const nestedLevels = tag.split("/").slice(levelCount)
  return [rename.to, ...nestedLevels].join("/")
}

/** The new name of a tag the rename changes; undefined for another tag, and for
 *  one that is already spelled the new way. */
export const findChangedTagName = (tag: string, rename: TagRename): string | undefined => {
  const newName = renameTagName(tag, rename)
  return newName === tag ? undefined : newName
}

// ── The tags property ───────────────────────────────────────────

/** An entry of a `tags` value with its tag renamed, or undefined when it is not
 *  text, not a tag, or another tag. A `#` before the name and a `/` after it
 *  stay. Spaces around the entry are dropped. */
const renameTagEntry = (entry: unknown, rename: TagRename): string | undefined => {
  if (typeof entry !== "string") return undefined
  const name = extractTagName(entry)

  if (!isObsidianTagName(name)) return undefined
  const newName = renameTagName(name, rename)

  if (!newName) return undefined
  const trimmedEntry = entry.trim()
  const leadingHash = trimmedEntry.startsWith("#") ? "#" : ""
  const trailingSlash = trimmedEntry.endsWith("/") ? "/" : ""
  return `${leadingHash}${newName}${trailingSlash}`
}

/** The text two entries of a list share when Obsidian keeps only one of them
 *  after a rename. It keeps both `work` and `work/`, though it reads them as one
 *  tag, so a `/` at the end stays in this text. */
const toDuplicateKey = (entry: string): string => foldTag(removeLeadingHash(entry.trim()))

/** A `tags` list with its tags renamed. A renamed entry is left out when the new
 *  list already has that tag, from another entry or from an earlier renamed one.
 *  Entries of other tags all stay, duplicates too. */
const renameTagsInList = (entries: ReadonlyArray<unknown>, rename: TagRename): unknown[] => {
  const otherTextEntries = entries
    .filter((entry) => typeof entry === "string")
    .filter((entry) => !renameTagEntry(entry, rename))
  // Grows as renamed entries are kept, so each is compared with the ones before it
  const keptKeys = new Set(otherTextEntries.map(toDuplicateKey))

  const newEntries: unknown[] = []
  for (const entry of entries) {
    const renamedEntry = renameTagEntry(entry, rename)

    if (!renamedEntry) {
      newEntries.push(entry)
      continue
    }
    const duplicateKey = toDuplicateKey(renamedEntry)

    if (keptKeys.has(duplicateKey)) continue
    keptKeys.add(duplicateKey)
    newEntries.push(renamedEntry)
  }
  return newEntries
}

/** A `tags` value with its tags renamed, and how many of its entries changed,
 *  with those left out as duplicates. A value with no changed entry is returned
 *  as it is. */
const renameTagsValue = (
  value: unknown,
  rename: TagRename,
): { value: unknown; occurrences: number } => {
  // Spaces around an entry are no reason to write a note that has the new name
  const isChanged = (entry: unknown): boolean => {
    const renamedEntry = renameTagEntry(entry, rename)
    return typeof entry === "string" && (renamedEntry ?? entry.trim()) !== entry.trim()
  }

  if (Array.isArray(value)) {
    const occurrences = value.filter(isChanged).length
    return { value: occurrences > 0 ? renameTagsInList(value, rename) : value, occurrences }
  }
  return isChanged(value)
    ? { value: renameTagEntry(value, rename), occurrences: 1 }
    : { value, occurrences: 0 }
}

// ── A whole note ────────────────────────────────────────────────

/** Why a note cannot be changed without a risk to its other text. */
type Refusal = { status: "refused"; reason: string }

/** Renames the tag in the note's properties and returns the text before the body.
 *  The value goes to the key Obsidian reads tags from, so a second `tags` key
 *  stays as it is. A block that is not valid YAML holds no tags. */
const renamePropertyTags = (params: {
  content: string
  properties: Readonly<Record<string, unknown>>
  rawTextBeforeBody: string
  rename: TagRename
}): { status: "renamed"; textBeforeBody: string; occurrences: number } | Refusal => {
  const { content, properties, rawTextBeforeBody, rename } = params
  const tagsKey = findTagsKey(properties)
  const currentValue = tagsKey ? properties[tagsKey] : undefined
  const { value, occurrences } = renameTagsValue(currentValue, rename)

  if (!tagsKey || occurrences === 0) {
    return { status: "renamed", textBeforeBody: rawTextBeforeBody, occurrences: 0 }
  }

  const { textBeforeBody } = splitNoteKeepingBlock(content)
  try {
    const editedText = mergePropertiesInPlace({ textBeforeBody, updates: { [tagsKey]: value } })

    if (editedText !== undefined)
      return { status: "renamed", textBeforeBody: editedText, occurrences }
    return {
      status: "refused",
      reason:
        "its properties block could only be written again whole, which can change its other properties",
    }
  } catch (error) {
    if (!(error instanceof UnsupportedPropertiesBlockError)) throw error
    return { status: "refused", reason: error.message }
  }
}

/** The note's new text, and how many places in it changed: 0 for a note without
 *  the tag, or one that spells it the new way everywhere. */
export type NoteTagRename = { status: "renamed"; content: string; occurrences: number } | Refusal

/**
 * Renames a tag and the tags nested under it in one note.
 * - `properties` are the note's properties, none for a block that is not valid YAML.
 * - `bodyTags` are the tags `locateBodyTags` finds in this note's body.
 * - All other text stays, line breaks included. Only a changed properties block
 *   loses a BOM and gets LF line breaks, as in every edit of a property.
 */
export const renameTagInNote = (params: {
  content: string
  properties: Readonly<Record<string, unknown>>
  bodyTags: ReadonlyArray<BodyTag>
  rename: TagRename
}): NoteTagRename => {
  const { content, properties, bodyTags, rename } = params
  // splitPropertiesBlock keeps the body's bytes, so the body ends `content`
  const { body } = splitPropertiesBlock(content)
  const rawTextBeforeBody = content.slice(0, content.length - body.length)
  const propertiesRename = renamePropertyTags({ content, properties, rawTextBeforeBody, rename })

  if (propertiesRename.status === "refused") return propertiesRename

  const changedTags = bodyTags.flatMap(({ name, start }) => {
    const newName = findChangedTagName(name, rename)
    return newName ? [{ name, start, newName }] : []
  })
  // A guard against a parser defect, which no known note has: an edit at a wrong
  // place would change other text and leave the tag
  const everyTagIsAtItsPlace = changedTags.every(({ name, start }) => {
    return body.startsWith(`#${name}`, start - 1)
  })

  if (!everyTagIsAtItsPlace) {
    return { status: "refused", reason: "a tag was not found at its place in the text" }
  }

  const edits = changedTags.map(({ name, start, newName }) => {
    return { start, end: start + name.length, replacement: newName }
  })
  return {
    status: "renamed",
    content: `${propertiesRename.textBeforeBody}${applyTextEdits(body, edits)}`,
    occurrences: propertiesRename.occurrences + edits.length,
  }
}
