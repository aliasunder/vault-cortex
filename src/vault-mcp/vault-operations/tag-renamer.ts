/** Renames a tag and the tags nested under it in every note, like Rename in
 *  Obsidian's Tags view. The rules for one note are in
 *  ../obsidian-markdown/tag-renames.ts. A call runs in this order:
 *    1. Read every note and work out its new text. Notes are found by their
 *       files, because the search index can be behind them.
 *    2. Refuse the whole rename, with nothing written, when a note cannot be
 *       handled, no note has the tag, or the new name is in use and the caller
 *       did not ask for a merge.
 *    3. Lock the notes to change, all or none, and write them. A write that fails
 *       leaves the others written, and the error says how to finish. */

import { isUtf8 } from "node:buffer"
import { readFile } from "node:fs/promises"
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
  findChangedTagName,
  type TagRename,
} from "../obsidian-markdown/tag-renames.js"
import { foldTag, parseFrontmatterTags } from "../obsidian-markdown/tags.js"
import { assertNoControlCharacters } from "../../utils/assert-no-control-characters.js"
import { describeError } from "../../utils/describe-error.js"
import { withExclusiveMultiFileLock } from "../../utils/file-write-lock.js"
import { isMissingPathError } from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { atomicWriteFile, resolveStoredPath, vaultFs } from "./vault-filesystem.js"

/** The notes read or written at once. It bounds the open files, and the notes of
 *  one rename that wait for the body-tag parser, which the file watcher also
 *  uses. */
const NOTE_CONCURRENCY = 10

/** The most characters of note text a rename holds between its plan and its
 *  writes, the old and the new text of each note counted. It covers a tag on
 *  thousands of ordinary notes and takes about 100 MB at most, because a character
 *  takes one or two bytes in memory. The notes past it are worked out again when
 *  they are written, which costs a second parse of each. */
const MAX_HELD_TEXT_CHARACTERS = 50_000_000

/** The most notes or tags an error lists, because a problem can be in every
 *  note of a vault. */
const MAX_LISTED_IN_ERROR = 10

/** The JSON a rename returns. The counts and paths are of the notes written, or
 *  on a dry run of the notes it would write. `renamed_tags` is worked out before
 *  the first write. */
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

type NoteFailure = { status: "failed"; path: string; reason: string }

/** A note's new text, and the text it was worked out from. */
type NoteChange = { path: string; sourceText: string; newText: string; occurrences: number }

/** What a rename needs from one note: the tags it has among those looked for, and
 *  its change when it has the old tag. */
type NoteReading =
  { status: "read"; tags: ReadonlyArray<string>; change: NoteChange | undefined } | NoteFailure

/** Tests that skip a note without parsing it when it cannot hold a searched tag. */
type TagMentionTests = {
  blockMayHoldTag: (blockText: string) => boolean
  bodyMayHoldTag: (body: string) => boolean
}

const createTagMentionTests = (searchedTags: ReadonlyArray<string>): TagMentionTests => {
  // foldTag gives `Σ` two forms, depending on the letter after it. A name cut
  // from its text could then fold differently, and its note would be skipped with
  // the old tag in it. foldLinkText gives `Σ` one form.
  const foldedTags = searchedTags.map(links.foldLinkText)
  // Matches `#` and a searched name, unless a letter, a digit or `-` goes on with
  // the name: `#projects` is another tag than `#project`. Every character that
  // can end a tag, and the `/` before a nested part, lets it match. So does `_`,
  // because it can close emphasis around the tag (`_#project_`).
  const tagsInBody = foldedTags.map((foldedTag) => {
    return new RegExp(`#${RegExp.escape(foldedTag)}(?![\\p{Ll}\\p{Lo}\\p{Nd}-])`, "u")
  })
  return {
    // YAML can write a letter of a name as an escape (`"\u0061"`)
    blockMayHoldTag: (blockText) => {
      if (blockText.includes("\\")) return true
      const foldedBlock = links.foldLinkText(blockText)
      return foldedTags.some((foldedTag) => foldedBlock.includes(foldedTag))
    },
    bodyMayHoldTag: (body) => {
      const foldedBody = links.foldLinkText(body)
      return tagsInBody.some((tagInBody) => tagInBody.test(foldedBody))
    },
  }
}

/** What stays the same for every note of one rename. */
type RenameContext = {
  vaultPath: string
  rename: TagRename
  /** The tags the rename looks for, each with the tags nested under it. */
  searchedTags: ReadonlyArray<string>
  mentionTests: TagMentionTests
  bodyTagParser: Pick<BodyTagParser, "parse">
}

/** The tags in a note's body, or why they cannot be read. A failed parse is
 *  never read as a body without tags, because the old tag would stay in it. */
const readBodyTags = async (
  params: { path: string; body: string; bodyTagParser: RenameContext["bodyTagParser"] },
  logger: Logger,
): Promise<{ status: "read"; bodyTags: ReadonlyArray<BodyTag> } | NoteFailure> => {
  const { path, body, bodyTagParser } = params
  const result = await bodyTagParser.parse({ notePath: path, body }, logger)

  switch (result.outcome) {
    case "parsed":
      return { status: "read", bodyTags: result.tags }
    case "no-candidate":
      return { status: "read", bodyTags: [] }
    case "over-limit":
      return { status: "failed", path, reason: "reading the tags in its text took too long" }
    case "failed":
    case "dropped":
      return { status: "failed", path, reason: "the tags in its text could not be read" }
    case "unavailable":
    case "closed":
      return {
        status: "failed",
        path,
        reason: "the server's tag parser was not running, so the same call can be sent again",
      }
  }
}

/** An error's code in brackets, for a message that leaves out the error's own
 *  text, which holds the server's path. */
const formatErrorCode = (error: unknown): string => {
  return isErrnoException(error) ? ` (${error.code})` : ""
}

type NoteText = {
  text: string
  /** False when the file holds bytes that are not UTF-8. The text has a
   *  replacement character for each, so saving it would lose them. */
  isValidUtf8: boolean
}

/** A note's text, or null when the note is gone. */
const readNoteText = async (
  { path, vaultPath }: { path: string; vaultPath: string },
  logger: Logger,
): Promise<{ status: "read"; noteText: NoteText | null } | NoteFailure> => {
  try {
    const bytes = await readFile(resolveStoredPath(vaultPath, path))
    return {
      status: "read",
      noteText: { text: bytes.toString("utf8"), isValidUtf8: isUtf8(bytes) },
    }
  } catch (error) {
    if (isMissingPathError(error)) return { status: "read", noteText: null }

    logger.error("tag rename could not read a note", { path, error: describeError(error) })
    return { status: "failed", path, reason: `it could not be read${formatErrorCode(error)}` }
  }
}

/** Finds the tags in a note's text and works out its new text. A note whose text
 *  cannot hold a searched tag is not parsed, and its reading lists no tags. */
const workOutNote = async (
  params: { path: string; noteText: NoteText; context: RenameContext },
  logger: Logger,
): Promise<NoteReading> => {
  const { path, noteText, context } = params
  const { rename, searchedTags, mentionTests, bodyTagParser } = context
  const { text: sourceText, isValidUtf8 } = noteText
  const { blockText, body } = splitPropertiesBlock(sourceText)
  const blockMayHoldTag = blockText !== null && mentionTests.blockMayHoldTag(blockText)
  const bodyMayHoldTag = mentionTests.bodyMayHoldTag(body)

  if (!blockMayHoldTag && !bodyMayHoldTag) return { status: "read", tags: [], change: undefined }

  const bodyReading = bodyMayHoldTag
    ? await readBodyTags({ path, body, bodyTagParser }, logger)
    : { status: "read" as const, bodyTags: [] }

  if (bodyReading.status === "failed") return bodyReading
  const { bodyTags } = bodyReading
  // Properties that cannot hold the tag are not parsed, so a block the parser
  // fails on does not stop a rename that has nothing to do there
  const properties = blockMayHoldTag ? parseNoteSkippingUnreadableBlock(sourceText).data : {}
  const noteRename = renameTagInNote({ content: sourceText, properties, bodyTags, rename })

  if (noteRename.status === "refused") return { status: "failed", path, reason: noteRename.reason }

  const { content: newText, occurrences } = noteRename

  if (occurrences > 0 && !isValidUtf8) {
    return {
      status: "failed",
      path,
      reason: "it holds bytes that are not UTF-8 text, and saving it would lose them",
    }
  }

  const noteTags = [...parseFrontmatterTags(properties), ...bodyTags.map(({ name }) => name)]
  const tags = noteTags.filter((tag) => {
    return searchedTags.some((searchedTag) => isSameOrNestedTag({ tag, parentTag: searchedTag }))
  })
  return {
    status: "read",
    // Copies, because V8 keeps a name cut from the note's text as a reference to
    // that text, and the plan would then hold every note whole. Today the Set
    // already breaks that reference, but nothing in the language promises it
    tags: structuredClone([...new Set(tags)]),
    change: occurrences > 0 ? { path, sourceText, newText, occurrences } : undefined,
  }
}

/** workOutNote, with any error it throws turned into the note's failure. The YAML
 *  library throws on lists nested thousands deep. Such an error would not name
 *  the note, and while notes are written it would end the call without saying
 *  which ones are left. */
const planNote = async (
  params: { path: string; noteText: NoteText; context: RenameContext },
  logger: Logger,
): Promise<NoteReading> => {
  try {
    return await workOutNote(params, logger)
  } catch (error) {
    const { path } = params
    logger.error("tag rename could not work out a note", { path, error: describeError(error) })
    return { status: "failed", path, reason: "its tags could not be read" }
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

/** The tags whose name changes. A tag that already has the new spelling is left
 *  out first: listDistinctTags keeps the first spelling it sees, so when only the
 *  letter case changes, a `project` seen first would hide the `Project` that
 *  changes. */
const listRenamedTags = (
  allTags: ReadonlyArray<string>,
  rename: TagRename,
): TagRenameResult["renamed_tags"] => {
  const changingTags = allTags.filter((tag) => findChangedTagName(tag, rename))
  return listDistinctTags(changingTags).flatMap((tag) => {
    // A changing tag always has a new name, so the check only narrows the type
    const newName = findChangedTagName(tag, rename)
    return newName ? [{ from: tag, to: newName }] : []
  })
}

// ── Errors ──────────────────────────────────────────────────────

const formatLimitedList = (items: ReadonlyArray<string>, separator: string): string => {
  const listedItems = items.slice(0, MAX_LISTED_IN_ERROR).join(separator)
  const unlistedCount = items.slice(MAX_LISTED_IN_ERROR).length
  return unlistedCount > 0 ? `${listedItems}${separator}and ${unlistedCount} more` : listedItems
}

const formatFailures = (failures: ReadonlyArray<NoteFailure>): string => {
  return formatLimitedList(
    failures.map(({ path, reason }) => `"${path}": ${reason}`),
    "; ",
  )
}

const formatTags = (tags: ReadonlyArray<string>): string => {
  return formatLimitedList(
    tags.map((tag) => `#${tag}`),
    ", ",
  )
}

// ── Planning the rename ─────────────────────────────────────────

/** A change in the plan. `heldChange` is left out for a note past
 *  MAX_HELD_TEXT_CHARACTERS. */
type PlannedChange = { path: string; occurrences: number; heldChange?: NoteChange }

type RenamePlan = {
  changes: ReadonlyArray<PlannedChange>
  renamedTags: TagRenameResult["renamed_tags"]
  /** Empty with `merge`, because the new name is then not looked for. */
  tagsInUse: string[]
}

/** Turns each change into its part of the plan, without its texts when they do
 *  not fit in MAX_HELD_TEXT_CHARACTERS. A shorter note after it can still fit. */
const createChangeHolder = (): ((change: NoteChange) => PlannedChange) => {
  // Grows with each held change, across the notes of one rename
  let heldCharacters = 0
  return (change) => {
    const { path, occurrences, sourceText, newText } = change
    const characters = sourceText.length + newText.length

    if (heldCharacters + characters > MAX_HELD_TEXT_CHARACTERS) return { path, occurrences }
    heldCharacters += characters
    return { path, occurrences, heldChange: change }
  }
}

/** What the plan keeps of one note. */
type PlannedNote =
  { status: "read"; tags: ReadonlyArray<string>; change: PlannedChange | undefined } | NoteFailure

/** Reads one listed note and plans its change; null when the note was deleted
 *  after the vault was listed. */
const planListedNote = async (
  params: {
    path: string
    context: RenameContext
    holdChange: (change: NoteChange) => PlannedChange
  },
  logger: Logger,
): Promise<PlannedNote | null> => {
  const { path, context, holdChange } = params
  const textReading = await readNoteText({ path, vaultPath: context.vaultPath }, logger)

  if (textReading.status === "failed") return textReading
  const { noteText } = textReading

  if (!noteText) return null
  const noteReading = await planNote({ path, noteText, context }, logger)

  if (noteReading.status === "failed") return noteReading
  const { tags, change } = noteReading
  return { status: "read", tags, change: change && holdChange(change) }
}

/** Reads every note and works out all changes, writing nothing. Throws when a
 *  note cannot be handled, and when no note has the tag. */
const planRename = async (context: RenameContext, logger: Logger): Promise<RenamePlan> => {
  const { vaultPath, rename } = context
  const holdChange = createChangeHolder()

  const readings = await mapWithConcurrency({
    items: await vaultFs.listNotes({ vaultPath }, logger),
    concurrency: NOTE_CONCURRENCY,
    mapper: (path) => planListedNote({ path, context, holdChange }, logger),
  })
  const failures = readings.filter((reading) => reading?.status === "failed")
  const readNotes = readings.filter((reading) => reading?.status === "read")
  const allTags = readNotes.flatMap(({ tags }) => tags)
  const tagsInUse = listTagsInUse(allTags, rename)

  if (failures.length > 0) {
    // Once the tag is changed by hand in these notes, the next call needs `merge`
    // and no longer looks for the new name. So only this error can say that other
    // notes use it.
    const inUseWarning =
      tagsInUse.length > 0
        ? `. New tag name "${rename.to}" is also in use, and a merge cannot be undone. Tags in use: ${formatTags(tagsInUse)}`
        : ""
    throw new Error(
      `tag rename aborted, nothing was written. Notes that could not be handled: ${formatFailures(failures)}${inUseWarning}`,
    )
  }

  const hasOldTag = allTags.some((tag) => isSameOrNestedTag({ tag, parentTag: rename.from }))

  if (!hasOldTag) throw new Error(`no note has the tag "${rename.from}"`)
  return {
    changes: readNotes.flatMap(({ change }) => change ?? []),
    renamedTags: listRenamedTags(allTags, rename),
    tagsInUse,
  }
}

// ── Writing the notes ───────────────────────────────────────────

type NoteWrite = { status: "written"; path: string; occurrences: number } | NoteFailure

/** Saves a note's new text. The note is read again first, because Obsidian or
 *  its Sync client can have saved it since:
 *  - a note with another text gets the rename in the text it has now;
 *  - a note that is gone, or no longer has the old tag, is left alone (null). */
const writeNoteChange = async (
  { plannedChange, context }: { plannedChange: PlannedChange; context: RenameContext },
  logger: Logger,
): Promise<NoteWrite | null> => {
  const { path, heldChange } = plannedChange
  const { vaultPath } = context
  const currentReading = await readNoteText({ path, vaultPath }, logger)

  if (currentReading.status === "failed") return currentReading
  const { noteText } = currentReading

  if (!noteText) return null

  const isHeldText = heldChange?.sourceText === noteText.text
  const reading = isHeldText
    ? { status: "read" as const, change: heldChange }
    : await planNote({ path, noteText, context }, logger)

  if (reading.status === "failed") return reading
  if (!reading.change) return null
  const { newText, occurrences } = reading.change

  try {
    const filePath = resolveStoredPath(vaultPath, path)
    await atomicWriteFile({ filePath, content: newText }, logger)
    return { status: "written", path, occurrences }
  } catch (error) {
    logger.error("tag rename could not write a note", { path, error: describeError(error) })
    return { status: "failed", path, reason: `it could not be written${formatErrorCode(error)}` }
  }
}

/** How to finish a rename that left some notes unwritten.
 *  - The same call again needs `merge`, because the notes already written now use
 *    the new name.
 *  - It is wrong when it would also change a tag this run already renamed:
 *    renaming `a/b` to `a` turns `a/b/b` into `a/b`, and a second run turns that
 *    into `a`. */
const describeFinish = (plan: RenamePlan, rename: TagRename): string => {
  const wouldRenameTwice = plan.renamedTags.some(({ to }) => findChangedTagName(to, rename))

  return wouldRenameTwice
    ? "To finish, change the tag in the remaining notes one by one, because the same call again would also change tags that are already renamed."
    : "To finish, make the same call again with merge set to true."
}

/** Writes all changes and returns the notes written. One note that fails does not
 *  stop the others, so one error covers every note that still has the tag. */
const writeChanges = async (
  { plan, context }: { plan: RenamePlan; context: RenameContext },
  logger: Logger,
): Promise<ReadonlyArray<{ path: string; occurrences: number }>> => {
  const { changes } = plan
  const lockPaths = changes.map(({ path }) => resolveStoredPath(context.vaultPath, path))
  const writes = await withExclusiveMultiFileLock(lockPaths, () => {
    return mapWithConcurrency({
      items: changes,
      concurrency: NOTE_CONCURRENCY,
      mapper: (plannedChange) => writeNoteChange({ plannedChange, context }, logger),
    })
  })
  const writtenNotes = writes.filter((write) => write?.status === "written")
  const failures = writes.filter((write) => write?.status === "failed")

  if (failures.length > 0) {
    throw new Error(
      `tag rename incomplete: ${writtenNotes.length} of ${changes.length} notes were written. ${describeFinish(plan, context.rename)} Notes that still have the old tag: ${formatFailures(failures)}`,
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
  // Only `to` is checked: Obsidian reads a tag that holds a control character, so
  // such a tag has to stay renamable
  assertNoControlCharacters(params.to, "to")
  const rename = parseTagRename(params)
  const { from, to } = rename
  // With `merge`, it does not matter whether other notes use the new name, so
  // they are not read for it
  const searchedTags = merge ? [from] : [from, to]
  const context: RenameContext = {
    vaultPath,
    rename,
    searchedTags,
    mentionTests: createTagMentionTests(searchedTags),
    bodyTagParser,
  }
  const plan = await planRename(context, logger)
  const { tagsInUse } = plan

  if (tagsInUse.length > 0 && !dryRun) {
    throw new Error(
      `new tag name "${to}" is already in use, and a merge cannot be undone; nothing was written. Tags in use: ${formatTags(tagsInUse)}`,
    )
  }

  const notes = dryRun ? plan.changes : await writeChanges({ plan, context }, logger)
  const occurrences = notes.reduce((sum, note) => sum + note.occurrences, 0)
  logger.info(dryRun ? "previewed a tag rename" : "renamed a tag", {
    from,
    to,
    dryRun,
    notesChanged: notes.length,
    occurrences,
  })
  return {
    ...(dryRun && { dry_run: true }),
    notes_changed: notes.length,
    occurrences,
    renamed_tags: plan.renamedTags,
    ...(tagsInUse.length > 0 && { already_in_use: tagsInUse }),
    notes: notes.map(({ path }) => path),
  }
}

export const tagRenamer = { renameTag }
