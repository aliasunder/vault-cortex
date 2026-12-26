/** Renames a tag and the tags nested under it in every note, like Rename in
 *  Obsidian's Tags view. The rules for one note are in
 *  ../obsidian-markdown/tag-renames.ts. A call runs in this order:
 *    1. Read every note and work out its new text. Notes are found by their
 *       files, because the search index can be behind them.
 *    2. Refuse the whole rename, with nothing written, when a note cannot be
 *       handled, no note has the tag, or the new name is in use and the caller
 *       did not ask for a merge.
 *    3. Lock the notes to change, all or none, and write them. A write that fails
 *       leaves the others written, and the same call with `merge` finishes. */

import type { Logger } from "../../logger.js"
import type { BodyTagParser } from "../search/body-tag-parser.js"
import type { BodyTag } from "../obsidian-markdown/body-tags.js"
import {
  parseNoteSkippingUnreadableBlock,
  splitPropertiesBlock,
} from "../obsidian-markdown/frontmatter.js"
import { links } from "../obsidian-markdown/links.js"
import {
  isSameOrNestedTag,
  parseTagRename,
  renameTagInNote,
  renameTagName,
  type TagRename,
} from "../obsidian-markdown/tag-renames.js"
import { foldTag, parseFrontmatterTags } from "../obsidian-markdown/tags.js"
import { describeError } from "../../utils/describe-error.js"
import { withExclusiveMultiFileLock } from "../../utils/file-write-lock.js"
import { readFileOrNull } from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { atomicWriteFile, resolveStoredPath, vaultFs } from "./vault-filesystem.js"

/** The notes read or written at once. It bounds the open files, and the notes of
 *  one rename that wait for the body-tag parser, which the file watcher also
 *  uses. */
const NOTE_CONCURRENCY = 10

/** The most notes or tags an error lists. */
const MAX_LISTED_IN_ERROR = 10

/** The JSON a rename returns. A dry run's counts and paths are of the notes it
 *  would write. */
type TagRenameResult = {
  dry_run?: true
  notes_changed: number
  /** The places changed in all notes: entries of a `tags` property and tags in
   *  the text. */
  occurrences: number
  renamed_tags: Array<{ from: string; to: string }>
  /** Only on a dry run without `merge`: the tags the rename would merge with. */
  already_in_use?: string[]
  notes: string[]
}

// ── Reading one note ────────────────────────────────────────────

type NoteRefusal = { status: "refused"; path: string; reason: string }

/** A note's new text, and the text it was worked out from. */
type NoteChange = { path: string; sourceText: string; newText: string; occurrences: number }

/** What a rename needs from one note. `change` is there when the note has the old
 *  tag. */
type NoteReading =
  { status: "read"; tags: ReadonlyArray<string>; change: NoteChange | undefined } | NoteRefusal

/** Tests that skip a note without parsing it when it cannot hold a searched tag. */
type TagMentionTests = {
  blockMayHoldTag: (blockText: string) => boolean
  bodyMayHoldTag: (body: string) => boolean
}

const createTagMentionTests = (searchedTags: ReadonlyArray<string>): TagMentionTests => {
  // foldTag gives `Σ` two forms, depending on the letter after it, so a name cut
  // from its text can fold differently there. foldLinkText gives it one.
  const foldedTags = searchedTags.map(links.foldLinkText)
  return {
    // YAML can write a letter of a name as an escape (`"\u0061"`)
    blockMayHoldTag: (blockText) => {
      if (blockText.includes("\\")) return true
      const foldedBlock = links.foldLinkText(blockText)
      return foldedTags.some((foldedTag) => foldedBlock.includes(foldedTag))
    },
    bodyMayHoldTag: (body) => {
      const foldedBody = links.foldLinkText(body)
      return foldedTags.some((foldedTag) => foldedBody.includes(`#${foldedTag}`))
    },
  }
}

/** What stays the same for every note of one rename. */
type RenameContext = {
  vaultPath: string
  rename: TagRename
  mentionTests: TagMentionTests
  bodyTagParser: Pick<BodyTagParser, "parse">
}

/** The tags in a note's body, or why they cannot be read. A failed parse is
 *  never read as a body without tags, because the old tag would stay in it. */
const readBodyTags = async (
  params: { path: string; body: string; bodyTagParser: RenameContext["bodyTagParser"] },
  logger: Logger,
): Promise<{ status: "read"; bodyTags: ReadonlyArray<BodyTag> } | NoteRefusal> => {
  const { path, body, bodyTagParser } = params
  const result = await bodyTagParser.parse({ notePath: path, body }, logger)

  switch (result.outcome) {
    case "parsed":
      return { status: "read", bodyTags: result.tags }
    case "no-candidate":
      return { status: "read", bodyTags: [] }
    case "over-limit":
      return { status: "refused", path, reason: "reading the tags in its text took too long" }
    case "failed":
    case "unavailable":
    case "dropped":
    case "closed":
      return { status: "refused", path, reason: "the tags in its text could not be read" }
  }
}

/** An error's code in brackets, for a message that leaves out the error's own
 *  text, which holds the server's path. */
const formatErrorCode = (error: unknown): string => {
  return isErrnoException(error) ? ` (${error.code})` : ""
}

/** A note's text, or null when the note is gone. */
const readNoteText = async (
  { path, vaultPath }: { path: string; vaultPath: string },
  logger: Logger,
): Promise<{ status: "read"; text: string | null } | NoteRefusal> => {
  try {
    return { status: "read", text: await readFileOrNull(resolveStoredPath(vaultPath, path)) }
  } catch (error) {
    logger.error("tag rename could not read a note", { path, error: describeError(error) })
    return { status: "refused", path, reason: `it could not be read${formatErrorCode(error)}` }
  }
}

/** Finds the tags in a note's text and works out its new text. Null when the
 *  text cannot hold a searched tag. */
const planNote = async (
  { path, sourceText }: { path: string; sourceText: string },
  { rename, mentionTests, bodyTagParser }: RenameContext,
  logger: Logger,
): Promise<NoteReading | null> => {
  const { blockText, body } = splitPropertiesBlock(sourceText)
  const blockMayHoldTag = blockText !== null && mentionTests.blockMayHoldTag(blockText)
  const bodyMayHoldTag = mentionTests.bodyMayHoldTag(body)

  if (!blockMayHoldTag && !bodyMayHoldTag) return null

  const bodyReading = bodyMayHoldTag
    ? await readBodyTags({ path, body, bodyTagParser }, logger)
    : { status: "read" as const, bodyTags: [] }

  if (bodyReading.status === "refused") return bodyReading
  const { bodyTags } = bodyReading
  const noteRename = renameTagInNote({ content: sourceText, bodyTags, rename })

  if (noteRename.status === "refused") return { ...noteRename, path }

  const { content: newText, occurrences } = noteRename
  const { data: properties } = parseNoteSkippingUnreadableBlock(sourceText)
  return {
    status: "read",
    tags: [...parseFrontmatterTags(properties), ...bodyTags.map(({ name }) => name)],
    change: occurrences > 0 ? { path, sourceText, newText, occurrences } : undefined,
  }
}

// ── The tags of all notes ───────────────────────────────────────

/** Each tag once, in the first spelling seen, sorted by name. */
const listDistinctTags = (tags: ReadonlyArray<string>): string[] => {
  const spellingByFoldedTag = new Map<string, string>()
  for (const tag of tags) {
    const foldedTag = foldTag(tag)

    if (!spellingByFoldedTag.has(foldedTag)) spellingByFoldedTag.set(foldedTag, tag)
  }
  return [...spellingByFoldedTag.values()].toSorted()
}

/** The tags that make the new name one in use: a tag that is not being renamed
 *  and equals the new name or is nested under it. */
const listTagsInUse = (allTags: ReadonlyArray<string>, { from, to }: TagRename): string[] => {
  const tagsInUse = allTags.filter((tag) => {
    return isSameOrNestedTag({ tag, parentTag: to }) && !isSameOrNestedTag({ tag, parentTag: from })
  })
  return listDistinctTags(tagsInUse)
}

/** The tags whose name changes. A spelling that is the new name already is left
 *  out before the distinct tags are listed, or it could stand for the others. */
const listRenamedTags = (
  allTags: ReadonlyArray<string>,
  rename: TagRename,
): TagRenameResult["renamed_tags"] => {
  const changingTags = allTags.filter((tag) => (renameTagName(tag, rename) ?? tag) !== tag)
  return listDistinctTags(changingTags).flatMap((tag) => {
    const newName = renameTagName(tag, rename)
    return newName ? [{ from: tag, to: newName }] : []
  })
}

// ── Errors ──────────────────────────────────────────────────────

const formatLimitedList = (items: ReadonlyArray<string>, separator: string): string => {
  const listedItems = items.slice(0, MAX_LISTED_IN_ERROR).join(separator)
  const unlistedCount = items.length - MAX_LISTED_IN_ERROR
  return unlistedCount > 0 ? `${listedItems}${separator}and ${unlistedCount} more` : listedItems
}

const formatRefusals = (refusals: ReadonlyArray<NoteRefusal>): string => {
  return formatLimitedList(
    refusals.map(({ path, reason }) => `"${path}": ${reason}`),
    "; ",
  )
}

// ── Planning the rename ─────────────────────────────────────────

type RenamePlan = {
  changes: ReadonlyArray<NoteChange>
  renamedTags: TagRenameResult["renamed_tags"]
  tagsInUse: ReadonlyArray<string>
}

/** Reads every note and works out all changes, writing nothing. Throws when a
 *  note cannot be handled, and when no note has the tag. */
const planRename = async (context: RenameContext, logger: Logger): Promise<RenamePlan> => {
  const { vaultPath, rename } = context

  const readings = await mapWithConcurrency({
    items: await vaultFs.listNotes({ vaultPath }, logger),
    concurrency: NOTE_CONCURRENCY,
    mapper: async (path) => {
      const reading = await readNoteText({ path, vaultPath }, logger)

      if (reading.status === "refused") return reading
      // The note was deleted after the vault was listed
      if (reading.text === null) return null
      return planNote({ path, sourceText: reading.text }, context, logger)
    },
  })
  const refusals = readings.filter((reading) => reading?.status === "refused")

  if (refusals.length > 0) {
    throw new Error(
      `tag rename aborted, nothing was written. Notes that could not be handled: ${formatRefusals(refusals)}`,
    )
  }

  const readNotes = readings.filter((reading) => reading?.status === "read")
  const allTags = readNotes.flatMap(({ tags }) => tags)
  const hasOldTag = allTags.some((tag) => isSameOrNestedTag({ tag, parentTag: rename.from }))

  if (!hasOldTag) throw new Error(`no note has the tag "${rename.from}"`)
  return {
    changes: readNotes.flatMap(({ change }) => change ?? []),
    renamedTags: listRenamedTags(allTags, rename),
    tagsInUse: listTagsInUse(allTags, rename),
  }
}

// ── Writing the notes ───────────────────────────────────────────

type NoteWrite = { status: "written"; path: string; occurrences: number } | NoteRefusal

/** Saves a note's new text. The note is read again first, because Obsidian or
 *  its Sync client can have saved it since:
 *  - a note with another text gets the rename in the text it has now;
 *  - a note that is gone, or no longer has the old tag, is left alone (null). */
const writeNoteChange = async (
  plannedChange: NoteChange,
  context: RenameContext,
  logger: Logger,
): Promise<NoteWrite | null> => {
  const { path } = plannedChange
  const { vaultPath } = context
  const currentReading = await readNoteText({ path, vaultPath }, logger)

  if (currentReading.status === "refused") return currentReading
  const { text: sourceText } = currentReading

  if (sourceText === null) return null

  const isUnchanged = sourceText === plannedChange.sourceText
  const reading = isUnchanged
    ? { status: "read" as const, change: plannedChange }
    : await planNote({ path, sourceText }, context, logger)

  if (reading?.status === "refused") return reading
  if (!reading?.change) return null
  const { newText, occurrences } = reading.change

  try {
    const filePath = resolveStoredPath(vaultPath, path)
    await atomicWriteFile({ filePath, content: newText }, logger)
    return { status: "written", path, occurrences }
  } catch (error) {
    logger.error("tag rename could not write a note", { path, error: describeError(error) })
    return { status: "refused", path, reason: `it could not be written${formatErrorCode(error)}` }
  }
}

/** Writes all changes and returns the notes written. One note that fails does not
 *  stop the others, so the error can name every note that still has the tag. */
const writeChanges = async (
  changes: ReadonlyArray<NoteChange>,
  context: RenameContext,
  logger: Logger,
): Promise<ReadonlyArray<{ path: string; occurrences: number }>> => {
  const lockPaths = changes.map(({ path }) => resolveStoredPath(context.vaultPath, path))
  const writes = await withExclusiveMultiFileLock(lockPaths, () => {
    return mapWithConcurrency({
      items: changes,
      concurrency: NOTE_CONCURRENCY,
      mapper: (change) => writeNoteChange(change, context, logger),
    })
  })
  const writtenNotes = writes.filter((write) => write?.status === "written")
  const refusals = writes.filter((write) => write?.status === "refused")

  if (refusals.length > 0) {
    throw new Error(
      `tag rename incomplete: ${writtenNotes.length} of ${changes.length} notes were written. To finish, make the same call again with merge set to true. Notes that still have the old tag: ${formatRefusals(refusals)}`,
    )
  }
  return writtenNotes
}

// ── The operation ───────────────────────────────────────────────

/** Renames a tag and the tags nested under it in every note. Notes in protected
 *  folders are included, because that protection covers only deletes and moves. */
const renameTag = async (
  params: {
    vaultPath: string
    from: string
    to: string
    /** Allows a new name that other notes already use. No later rename can take
     *  the merged tags apart. */
    merge: boolean
    dryRun: boolean
    bodyTagParser: Pick<BodyTagParser, "parse">
  },
  logger: Logger,
): Promise<TagRenameResult> => {
  const { vaultPath, merge, dryRun, bodyTagParser } = params
  const rename = parseTagRename(params)
  const { from, to } = rename
  // With `merge`, it does not matter whether other notes use the new name, so
  // they are not read for it
  const mentionTests = createTagMentionTests(merge ? [from] : [from, to])
  const context: RenameContext = { vaultPath, rename, mentionTests, bodyTagParser }
  const plan = await planRename(context, logger)
  const tagsInUse = merge ? [] : plan.tagsInUse

  if (tagsInUse.length > 0 && !dryRun) {
    const hashedTags = tagsInUse.map((tag) => `#${tag}`)
    throw new Error(
      `new tag name "${to}" is already in use, and a merge cannot be undone; nothing was written. Tags in use: ${formatLimitedList(hashedTags, ", ")}`,
    )
  }

  const notes = dryRun ? plan.changes : await writeChanges(plan.changes, context, logger)
  const occurrences = notes.reduce((sum, note) => sum + note.occurrences, 0)
  logger.info("renamed a tag", { from, to, dryRun, notesChanged: notes.length, occurrences })
  return {
    ...(dryRun && { dry_run: true }),
    notes_changed: notes.length,
    occurrences,
    renamed_tags: plan.renamedTags,
    ...(tagsInUse.length > 0 && { already_in_use: [...tagsInUse] }),
    notes: notes.map(({ path }) => path),
  }
}

export const tagRenamer = { renameTag }
