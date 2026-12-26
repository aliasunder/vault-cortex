/** What renaming a tag changes in one note, by the rules Obsidian 1.16.2's Tags
 *  view follows. They were recorded from the running app, not read from it. */

import { applyTextEdits } from "../../utils/apply-text-edits.js"
import type { BodyTag } from "./body-tags.js"
import {
  parseNoteSkippingUnreadableBlock,
  splitNoteKeepingBlock,
  splitPropertiesBlock,
  UnsupportedPropertiesBlockError,
} from "./frontmatter.js"
import { mergePropertiesInPlace } from "./properties-block-edits.js"
import { extractTagName, findTagsKey, foldTag, isObsidianTagName } from "./tags.js"

// ── Names ───────────────────────────────────────────────────────

/** A tag's old and new names, both without the `#`. */
export type TagRename = Readonly<{ from: string; to: string }>

const removeLeadingHash = (text: string): string => {
  return text.startsWith("#") ? text.slice(1) : text
}

/** Whether a tag is `parentTag` or nested under it, in any letter case. */
export const isSameOrNestedTag = (params: { tag: string; parentTag: string }): boolean => {
  const foldedTag = foldTag(params.tag)
  const foldedParentTag = foldTag(params.parentTag)
  return foldedTag === foldedParentTag || foldedTag.startsWith(`${foldedParentTag}/`)
}

/** Reads the two names a caller gives, with or without the `#`, and refuses the
 *  names Obsidian refuses. */
export const parseTagRename = (names: { from: string; to: string }): TagRename => {
  const from = removeLeadingHash(names.from)
  const to = removeLeadingHash(names.to)

  if (!isObsidianTagName(from)) {
    throw new Error(
      `invalid tag name "${names.from}": a tag name has no spaces, no punctuation but _ - and /, and at least one character that is not a digit`,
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
export const renameTagName = (tag: string, rename: TagRename): string | undefined => {
  if (!isSameOrNestedTag({ tag, parentTag: rename.from })) return undefined

  // Cut by levels, because a letter such as `İ` is longer in lowercase, so the
  // two spellings of the old name can differ in length
  const levelCount = rename.from.split("/").length
  const nestedLevels = tag.split("/").slice(levelCount)
  return [rename.to, ...nestedLevels].join("/")
}

// ── The tags property ───────────────────────────────────────────

/** An entry of a `tags` value with its tag renamed, or undefined when it is not
 *  text, not a tag, or another tag. A `#` before the name and a `/` after it
 *  stay. */
const renameTagEntry = (entry: unknown, rename: TagRename): string | undefined => {
  if (typeof entry !== "string") return undefined
  const name = extractTagName(entry)

  if (!isObsidianTagName(name)) return undefined
  const newName = renameTagName(name, rename)

  if (!newName) return undefined
  const trimmedEntry = entry.trim()
  const nameStart = trimmedEntry.indexOf(name)
  const textAfterName = trimmedEntry.slice(nameStart + name.length)
  return `${trimmedEntry.slice(0, nameStart)}${newName}${textAfterName}`
}

/** The text two entries of a list share when Obsidian keeps only one of them
 *  after a rename. A `/` at the end sets them apart. */
const toDuplicateKey = (entry: unknown): string | undefined => {
  return typeof entry === "string" ? foldTag(removeLeadingHash(entry.trim())) : undefined
}

/** A `tags` list with its tags renamed. A renamed entry is left out when the list
 *  has that tag already. Duplicates the rename does not make stay. */
const renameTagsInList = (entries: ReadonlyArray<unknown>, rename: TagRename): unknown[] => {
  const otherEntries = entries.filter((entry) => !renameTagEntry(entry, rename))
  // Grows as renamed entries are kept, so each is compared with the ones before it
  const keptKeys = new Set(otherEntries.map(toDuplicateKey))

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

/** A `tags` value with its tags renamed, and how many of its entries changed. A
 *  value with no changed entry is returned as it is, duplicates too. */
const renameTagsValue = (
  value: unknown,
  rename: TagRename,
): { value: unknown; occurrences: number } => {
  const isChanged = (entry: unknown): boolean => {
    return (renameTagEntry(entry, rename) ?? entry) !== entry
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
  textBeforeBody: string
  rename: TagRename
}): { status: "renamed"; textBeforeBody: string; occurrences: number } | Refusal => {
  const { content, textBeforeBody, rename } = params
  const { data } = parseNoteSkippingUnreadableBlock(content)
  const tagsKey = findTagsKey(data)
  const { value, occurrences } = renameTagsValue(tagsKey ? data[tagsKey] : undefined, rename)

  if (!tagsKey || occurrences === 0) return { status: "renamed", textBeforeBody, occurrences: 0 }

  try {
    const editedText = mergePropertiesInPlace({
      textBeforeBody: splitNoteKeepingBlock(content).textBeforeBody,
      updates: { [tagsKey]: value },
    })

    // The new block is never empty, because it holds at least the tags
    if (editedText) return { status: "renamed", textBeforeBody: editedText, occurrences }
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
 * - `bodyTags` are the tags `locateBodyTags` finds in this note's body.
 * - All other text stays, line breaks included. Only a changed properties block
 *   loses a BOM and gets LF line breaks, as in every edit of a property.
 */
export const renameTagInNote = (params: {
  content: string
  bodyTags: ReadonlyArray<BodyTag>
  rename: TagRename
}): NoteTagRename => {
  const { content, bodyTags, rename } = params
  // The body is always the end of the note's text
  const { body } = splitPropertiesBlock(content)
  const textBeforeBody = content.slice(0, content.length - body.length)
  const propertiesRename = renamePropertyTags({ content, textBeforeBody, rename })

  if (propertiesRename.status === "refused") return propertiesRename

  const changedTags = bodyTags.flatMap(({ name, start }) => {
    const newName = renameTagName(name, rename)
    return newName && newName !== name ? [{ name, start, newName }] : []
  })
  // An edit at a wrong place would change other text and leave the tag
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
