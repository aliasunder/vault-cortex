/** Renames a tag and the tags nested under it in every note, like Rename in
 *  Obsidian's Tags view. The rules for one note are in
 *  ../obsidian-markdown/tag-rename-rules.ts. `renameTag` runs in this order:
 *    1. `planRename` reads every note and builds its new text, writing nothing.
 *       Notes are found by their files, because the search index can be behind
 *       them. It refuses the whole rename when the tag cannot be renamed in one
 *       of the notes, or when no note has the tag.
 *    2. `renameTag` refuses a new name that is in use, unless the caller asked
 *       for a merge or a dry run. A dry run ends here, and its result lists the
 *       tags in use.
 *    3. `writeNotes` locks the notes to change, all or none, and saves them. A
 *       save that fails leaves the others saved, and the error says how to finish.
 *
 *  A function that cannot rename the tag in its note throws. `runOnEachNote`
 *  catches it and goes on with the other notes, so one error can cover every such
 *  note. */

import { isUtf8 } from "node:buffer"
import { readFile } from "node:fs/promises"
import type { Logger } from "../../logger.js"
import type { BodyTagParser } from "../search/body-tag-parser.js"
import type { BodyTag } from "../obsidian-markdown/body-tags.js"
import {
  parseNoteSkippingUnreadableBlock,
  splitPropertiesBlock,
  UnsupportedPropertiesBlockError,
} from "../obsidian-markdown/frontmatter.js"
import { links } from "../obsidian-markdown/links.js"
import {
  getNewTagNameIfChanged,
  isSameOrNestedTag,
  TagRenameError,
  parseTagRename,
  renameTagInNote,
  type TagRename,
} from "../obsidian-markdown/tag-rename-rules.js"
import { foldTag, parseFrontmatterTags } from "../obsidian-markdown/tags.js"
import { assertNoControlCharacters } from "../../utils/assert-no-control-characters.js"
import { describeError } from "../../utils/describe-error.js"
import { withExclusiveMultiFileLock } from "../../utils/file-write-lock.js"
import { isMissingPathError } from "../../utils/fs.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { atomicWriteFile, resolveStoredPath, vaultFs } from "./vault-filesystem.js"
import { EarlierTextNotKeptError } from "./version-history/contract/change-recorder-contract.js"
import type { ChangeRecording } from "./version-history/contract/change-recorder-contract.js"

/** The notes read or written at once. It bounds the open files, and the notes of
 *  one rename that wait for the body-tag parser, which the file watcher also
 *  uses. */
const NOTE_CONCURRENCY = 10

/** The most characters of note text a rename keeps in memory between its plan
 *  and its writes, the old and the new text of each note counted. It covers a tag
 *  on thousands of ordinary notes and takes about 100 MB at most, because a
 *  character takes one or two bytes in memory. The new text of a note past it is
 *  built again when the note is written, which costs a second parse. */
const MAX_CHARACTERS_IN_MEMORY = 50_000_000

/** The most notes or tags an error lists, because a problem can be in every
 *  note of a vault. */
const MAX_LISTED_IN_ERROR = 10

/** The JSON a rename returns. The counts and paths are of the notes written, or
 *  on a dry run of the notes it would write. `renamed_tags` is found before the
 *  first write. */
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

// ── What a rename looks for ────────────────────────────────────

/** Cheap tests of a note's text, made before it is parsed. A note that fails both
 *  cannot hold a tag the rename looks for. */
type TagPrecheck = {
  propertiesMayHoldTag: (blockText: string) => boolean
  bodyMayHoldTag: (body: string) => boolean
}

const createTagPrecheck = (tagsToFind: ReadonlyArray<string>): TagPrecheck => {
  // foldTag gives `Σ` two forms, depending on the letter after it. A name cut
  // from its text could then fold differently, and its note would be skipped with
  // the old tag in it. foldLinkText gives `Σ` one form.
  const foldedTags = tagsToFind.map(links.foldLinkText)
  // Matches `#` and a searched name, unless a letter, a digit or `-` goes on with
  // the name: `#projects` is another tag than `#project`. Every character that
  // can end a tag, and the `/` before a nested part, lets it match. So does `_`,
  // because it can close emphasis around the tag (`_#project_`).
  const bodyTagPatterns = foldedTags.map((foldedTag) => {
    return new RegExp(`#${RegExp.escape(foldedTag)}(?![\\p{Ll}\\p{Lo}\\p{Nd}-])`, "u")
  })
  return {
    // YAML can write a letter of a name as an escape (`"\u0061"`)
    propertiesMayHoldTag: (blockText) => {
      if (blockText.includes("\\")) return true
      const foldedBlock = links.foldLinkText(blockText)
      return foldedTags.some((foldedTag) => foldedBlock.includes(foldedTag))
    },
    bodyMayHoldTag: (body) => {
      const foldedBody = links.foldLinkText(body)
      return bodyTagPatterns.some((pattern) => pattern.test(foldedBody))
    },
  }
}

/** What stays the same for every note of one rename. */
type RenameContext = {
  vaultPath: string
  rename: TagRename
  /** The old name and, unless the caller asked for a merge, the new name, whose
   *  use elsewhere stops the rename. Each stands for its nested tags too. */
  tagsToFind: ReadonlyArray<string>
  tagPrecheck: TagPrecheck
  bodyTagParser: Pick<BodyTagParser, "parse">
} & ChangeRecording

// ── Reading one note ───────────────────────────────────────────

/** An error's code in brackets, for a message that leaves out the error's own
 *  text, which holds the server's path. */
const formatErrorCode = (error: unknown): string => {
  return isErrnoException(error) ? ` (${error.code})` : ""
}

type NoteFile = {
  text: string
  /** False when the file holds bytes that are not UTF-8. The text has a
   *  replacement character for each, so saving it would lose them. */
  isValidUtf8: boolean
}

/** Null when the note is gone. */
const readNoteFile = async (
  { path, vaultPath }: { path: string; vaultPath: string },
  logger: Logger,
): Promise<NoteFile | null> => {
  try {
    const bytes = await readFile(resolveStoredPath(vaultPath, path))
    return { text: bytes.toString("utf8"), isValidUtf8: isUtf8(bytes) }
  } catch (error) {
    if (isMissingPathError(error)) return null

    logger.error("tag rename could not read a note", { path, error: describeError(error) })
    throw new TagRenameError(`it could not be read${formatErrorCode(error)}`)
  }
}

/** The tags in a note's body. A failed parse throws and is never read as a body
 *  without tags, because the old tag would stay in it. */
const readBodyTags = async (
  params: { path: string; body: string; bodyTagParser: RenameContext["bodyTagParser"] },
  logger: Logger,
): Promise<ReadonlyArray<BodyTag>> => {
  const { path, body, bodyTagParser } = params
  const result = await bodyTagParser.parse({ notePath: path, body }, logger)

  switch (result.outcome) {
    case "parsed":
      return result.tags
    case "no-candidate":
      return []
    case "over-limit":
      throw new TagRenameError("reading the tags in its text took too long")
    case "failed":
    case "dropped":
      throw new TagRenameError("the tags in its text could not be read")
    case "unavailable":
    case "closed":
      throw new TagRenameError(
        "the server's tag parser was not running, so the same call can be sent again",
      )
  }
}

type PropertiesAndBodyTags = {
  properties: Readonly<Record<string, unknown>>
  bodyTags: ReadonlyArray<BodyTag>
}

/** The parts of a note that can hold a tag. A part that fails the precheck is
 *  returned empty. */
const readPropertiesAndBodyTags = async (
  params: { path: string; text: string; context: RenameContext },
  logger: Logger,
): Promise<PropertiesAndBodyTags> => {
  const { path, text, context } = params
  const { tagPrecheck, bodyTagParser } = context
  const { blockText, body } = splitPropertiesBlock(text)

  const bodyTags = tagPrecheck.bodyMayHoldTag(body)
    ? await readBodyTags({ path, body, bodyTagParser }, logger)
    : []

  // The YAML library throws on lists nested thousands deep, and a block without
  // the tag must not stop the rename that way
  const needsProperties = blockText !== null && tagPrecheck.propertiesMayHoldTag(blockText)
  const properties = needsProperties ? parseNoteSkippingUnreadableBlock(text).data : {}
  return { properties, bodyTags }
}

/** The tags of a note that are one of `tagsToFind` or nested under one. */
const findMatchingTags = (
  { properties, bodyTags }: PropertiesAndBodyTags,
  tagsToFind: ReadonlyArray<string>,
): string[] => {
  const noteTags = [...parseFrontmatterTags(properties), ...bodyTags.map(({ name }) => name)]
  const matchingTags = noteTags.filter((tag) => {
    return tagsToFind.some((tagToFind) => isSameOrNestedTag({ tag, parentTag: tagToFind }))
  })
  // The copy lets go of the note's text. V8 can store a name cut from a text as a
  // reference to that text, and the names of all notes are kept until the end.
  return structuredClone([...new Set(matchingTags)])
}

// ── Renaming in one note ───────────────────────────────────────

type NoteChange = { path: string; oldText: string; newText: string; occurrences: number }

/** Null when the rename changes nothing in the note. */
const buildNoteChange = (params: {
  path: string
  noteFile: NoteFile
  propertiesAndBodyTags: PropertiesAndBodyTags
  rename: TagRename
}): NoteChange | null => {
  const { path, noteFile, propertiesAndBodyTags, rename } = params
  const { text: oldText, isValidUtf8 } = noteFile
  const { content: newText, occurrences } = renameTagInNote({
    content: oldText,
    ...propertiesAndBodyTags,
    rename,
  })

  if (occurrences === 0) return null

  // Only a note that would be saved has to be UTF-8
  if (!isValidUtf8) {
    throw new TagRenameError(
      "it holds bytes that are not UTF-8 text, and saving it would lose them",
    )
  }
  return { path, oldText, newText, occurrences }
}

// ── Going through many notes ───────────────────────────────────

type NoteFailure = { path: string; reason: string }

const buildNoteFailure = (
  { path, error }: { path: string; error: unknown },
  logger: Logger,
): NoteFailure => {
  const hasMessageForCaller =
    error instanceof TagRenameError || error instanceof UnsupportedPropertiesBlockError

  if (hasMessageForCaller) return { path, reason: error.message }

  // Any other error has to name its note too: the YAML library throws on lists
  // nested thousands deep, and while notes are written such an error would end
  // the call without saying which notes are left
  logger.error("tag rename could not read a note's tags", { path, error: describeError(error) })
  return { path, reason: "its tags could not be read" }
}

/** Runs `runOnNote` on every note, a few at a time, and goes on after a note it
 *  throws on. A note it returns null for is in neither list. */
const runOnEachNote = async <Note extends { path: string }, Result extends object>(
  params: { notes: ReadonlyArray<Note>; runOnNote: (note: Note) => Promise<Result | null> },
  logger: Logger,
): Promise<{ results: Result[]; failures: NoteFailure[] }> => {
  const { notes, runOnNote } = params
  const outcomes = await mapWithConcurrency({
    items: notes,
    concurrency: NOTE_CONCURRENCY,
    mapper: async (note) => {
      try {
        return { result: await runOnNote(note), failure: null }
      } catch (error) {
        return { result: null, failure: buildNoteFailure({ path: note.path, error }, logger) }
      }
    },
  })
  return {
    results: outcomes.map(({ result }) => result).filter((result) => result !== null),
    failures: outcomes.map(({ failure }) => failure).filter((failure) => failure !== null),
  }
}

// ── The tags found in all notes ──────────────────────────────────────

/** Each tag once, in the first spelling seen, sorted by name. */
const listDistinctTagsIgnoringCase = (tags: ReadonlyArray<string>): string[] => {
  const spellingByFoldedTag = new Map<string, string>()
  for (const tag of tags) {
    const foldedTag = foldTag(tag)

    if (!spellingByFoldedTag.has(foldedTag)) spellingByFoldedTag.set(foldedTag, tag)
  }
  return [...spellingByFoldedTag.values()].toSorted()
}

/** The tags that make the new name one in use: a tag that is not being renamed
 *  and equals the new name or is nested under it. */
const listTagsUsingNewName = (
  matchingTags: ReadonlyArray<string>,
  { from, to }: TagRename,
): string[] => {
  const tagsUsingNewName = matchingTags.filter((tag) => {
    return isSameOrNestedTag({ tag, parentTag: to }) && !isSameOrNestedTag({ tag, parentTag: from })
  })
  return listDistinctTagsIgnoringCase(tagsUsingNewName)
}

/** The tags whose name changes. A tag that already has the new spelling is left
 *  out first. When only the letter case changes, a `project` seen first would
 *  otherwise hide the `Project` that changes, because
 *  listDistinctTagsIgnoringCase keeps the first spelling it sees. */
const listRenamedTags = (
  matchingTags: ReadonlyArray<string>,
  rename: TagRename,
): TagRenameResult["renamed_tags"] => {
  const changingTags = matchingTags.filter((tag) => getNewTagNameIfChanged(tag, rename))
  return listDistinctTagsIgnoringCase(changingTags).flatMap((tag) => {
    // A changing tag always has a new name, so the check only narrows the type
    const newName = getNewTagNameIfChanged(tag, rename)
    return newName ? [{ from: tag, to: newName }] : []
  })
}

// ── Error text ─────────────────────────────────────────────────

const formatLimitedList = (items: ReadonlyArray<string>, separator: string): string => {
  const listedItems = items.slice(0, MAX_LISTED_IN_ERROR).join(separator)
  const unlistedCount = items.slice(MAX_LISTED_IN_ERROR).length
  return unlistedCount > 0 ? `${listedItems}${separator}and ${unlistedCount} more` : listedItems
}

const formatNoteFailures = (failures: ReadonlyArray<NoteFailure>): string => {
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

/** The error for a rename stopped before the first write. It also says when the
 *  new name is in use: once the tag is changed by hand in the listed notes, the
 *  next call needs `merge`, and a call with `merge` no longer looks for that. */
const buildAbortError = (params: {
  failures: ReadonlyArray<NoteFailure>
  tagsUsingNewName: ReadonlyArray<string>
  newName: string
}): Error => {
  const { failures, tagsUsingNewName, newName } = params
  const inUseWarning =
    tagsUsingNewName.length > 0
      ? `. New tag name "${newName}" is also in use, and no other rename can take merged tags apart. Tags in use: ${formatTags(tagsUsingNewName)}`
      : ""
  return new Error(
    `tag rename aborted, nothing was written. Notes that could not be handled: ${formatNoteFailures(failures)}${inUseWarning}`,
  )
}

// ── Planning the rename ────────────────────────────────────────

/** A note the rename changes. `changeInMemory` is left out for a note past
 *  MAX_CHARACTERS_IN_MEMORY. */
type NoteToWrite = { path: string; occurrences: number; changeInMemory?: NoteChange }

/** What was found in one note. `noteToWrite` is null for a note that keeps its
 *  text. */
type PlannedNote = { matchingTags: string[]; noteToWrite: NoteToWrite | null }

type RenamePlan = {
  notesToWrite: ReadonlyArray<NoteToWrite>
  renamedTags: TagRenameResult["renamed_tags"]
  /** Empty with `merge`, because the new name is then not looked for. */
  tagsUsingNewName: string[]
}

/** Reads every note and builds all changes, writing nothing. Throws when the
 *  rename cannot be done in one of them, and when no note has the tag. */
const planRename = async (context: RenameContext, logger: Logger): Promise<RenamePlan> => {
  const { vaultPath, rename, tagsToFind } = context
  const notePaths = await vaultFs.listNotes({ vaultPath }, logger)

  // Grows with each change that stays in memory
  let charactersInMemory = 0
  const buildNoteToWrite = (change: NoteChange): NoteToWrite => {
    const { path, occurrences, oldText, newText } = change
    const totalCharacters = charactersInMemory + oldText.length + newText.length

    // A shorter note after this one can still fit
    if (totalCharacters > MAX_CHARACTERS_IN_MEMORY) return { path, occurrences }
    charactersInMemory = totalCharacters
    return { path, occurrences, changeInMemory: change }
  }

  const planNote = async ({ path }: { path: string }): Promise<PlannedNote | null> => {
    const noteFile = await readNoteFile({ path, vaultPath }, logger)

    // Deleted since the notes were listed
    if (!noteFile) return null
    const { text } = noteFile
    const propertiesAndBodyTags = await readPropertiesAndBodyTags({ path, text, context }, logger)
    const matchingTags = findMatchingTags(propertiesAndBodyTags, tagsToFind)

    if (matchingTags.length === 0) return { matchingTags, noteToWrite: null }
    const change = buildNoteChange({ path, noteFile, propertiesAndBodyTags, rename })
    return { matchingTags, noteToWrite: change && buildNoteToWrite(change) }
  }

  const { results: plannedNotes, failures } = await runOnEachNote(
    { notes: notePaths.map((path) => ({ path })), runOnNote: planNote },
    logger,
  )
  const matchingTags = plannedNotes.flatMap((plannedNote) => plannedNote.matchingTags)
  const tagsUsingNewName = listTagsUsingNewName(matchingTags, rename)

  if (failures.length > 0) {
    throw buildAbortError({ failures, tagsUsingNewName, newName: rename.to })
  }

  const hasOldTag = matchingTags.some((tag) => {
    return isSameOrNestedTag({ tag, parentTag: rename.from })
  })

  if (!hasOldTag) throw new Error(`no note has the tag "${rename.from}"`)
  return {
    notesToWrite: plannedNotes
      .map(({ noteToWrite }) => noteToWrite)
      .filter((noteToWrite) => noteToWrite !== null),
    renamedTags: listRenamedTags(matchingTags, rename),
    tagsUsingNewName,
  }
}

// ── Writing the notes ──────────────────────────────────────────

type WrittenNote = { path: string; occurrences: number }

/** The change planned for the note, or one built again when it cannot be used: the
 *  note's text is another one now, or the change was not kept in memory. */
const getChangeForCurrentText = async (
  params: { noteToWrite: NoteToWrite; noteFile: NoteFile; context: RenameContext },
  logger: Logger,
): Promise<NoteChange | null> => {
  const { noteToWrite, noteFile, context } = params
  const { path, changeInMemory } = noteToWrite
  const { text, isValidUtf8 } = noteFile

  // Two files can differ in bytes that are not UTF-8 and give the same text, so
  // such a note goes on to buildNoteChange, which refuses it
  const canUsePlannedChange = isValidUtf8 && changeInMemory?.oldText === text

  if (canUsePlannedChange) return changeInMemory
  const propertiesAndBodyTags = await readPropertiesAndBodyTags({ path, text, context }, logger)
  return buildNoteChange({ path, noteFile, propertiesAndBodyTags, rename: context.rename })
}

/** Saves a note's new text. The note is read again first, because Obsidian or
 *  its Sync client can have saved it since:
 *  - a note whose text changed gets the rename in the text it has now;
 *  - a note that is gone, or no longer has the old tag, is left alone (null). */
const writeNote = async (
  { noteToWrite, context }: { noteToWrite: NoteToWrite; context: RenameContext },
  logger: Logger,
): Promise<WrittenNote | null> => {
  const { path } = noteToWrite
  const { vaultPath, changeRecorder } = context
  const noteFile = await readNoteFile({ path, vaultPath }, logger)

  if (!noteFile) return null
  const change = await getChangeForCurrentText({ noteToWrite, noteFile, context }, logger)

  if (!change) return null

  try {
    const filePath = resolveStoredPath(vaultPath, path)
    await atomicWriteFile({ filePath, content: change.newText, changeRecorder }, logger)
  } catch (error) {
    if (error instanceof EarlierTextNotKeptError) throw new TagRenameError(error.message)
    logger.error("tag rename could not write a note", { path, error: describeError(error) })
    throw new TagRenameError(`it could not be written${formatErrorCode(error)}`)
  }
  return { path, occurrences: change.occurrences }
}

/** How to finish a rename that left some notes unwritten.
 *  - The same call again needs `merge`, because the notes already written now use
 *    the new name.
 *  - It is wrong when it would also change a tag this run already renamed:
 *    renaming `a/b` to `a` turns `a/b/b` into `a/b`, and a second run turns that
 *    into `a`. */
const describeHowToFinish = (renamedTags: RenamePlan["renamedTags"], rename: TagRename): string => {
  const wouldRenameTwice = renamedTags.some(({ to }) => getNewTagNameIfChanged(to, rename))

  return wouldRenameTwice
    ? "To finish, change the tag in the remaining notes one by one, because the same call again would also change tags that are already renamed."
    : "To finish, make the same call again with merge set to true."
}

/** Writes the notes of the plan and returns those written.
 *  - Throws at once, with nothing written, when another call is writing one of them.
 *  - Throws after the last note when some could not be written, so one error covers
 *    every note that still has the tag. */
const writeNotes = async (
  { plan, context }: { plan: RenamePlan; context: RenameContext },
  logger: Logger,
): Promise<ReadonlyArray<WrittenNote>> => {
  const { notesToWrite, renamedTags } = plan
  const { vaultPath, rename } = context
  const lockPaths = notesToWrite.map(({ path }) => resolveStoredPath(vaultPath, path))
  const { results: writtenNotes, failures } = await withExclusiveMultiFileLock(lockPaths, () => {
    return runOnEachNote(
      {
        notes: notesToWrite,
        runOnNote: (noteToWrite) => writeNote({ noteToWrite, context }, logger),
      },
      logger,
    )
  })

  if (failures.length > 0) {
    throw new Error(
      `tag rename incomplete: ${writtenNotes.length} of ${notesToWrite.length} notes were written. ${describeHowToFinish(renamedTags, rename)} Notes that still have the old tag: ${formatNoteFailures(failures)}`,
    )
  }
  return writtenNotes
}

// ── The operation ──────────────────────────────────────────────

/** Notes in protected folders are included, because that protection covers only
 *  deletes and moves. */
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
  } & ChangeRecording,
  logger: Logger,
): Promise<TagRenameResult> => {
  const { vaultPath, merge, dryRun, bodyTagParser, changeRecorder } = params
  // Only `to` is checked: Obsidian reads a tag that holds a control character, so
  // such a tag has to stay renamable
  assertNoControlCharacters(params.to, "to")
  const rename = parseTagRename(params)
  const { from, to } = rename
  // With `merge`, it does not matter whether other notes use the new name, so
  // they are not read for it
  const tagsToFind = merge ? [from] : [from, to]
  const context: RenameContext = {
    vaultPath,
    rename,
    tagsToFind,
    tagPrecheck: createTagPrecheck(tagsToFind),
    bodyTagParser,
    changeRecorder,
  }
  const plan = await planRename(context, logger)
  const { notesToWrite, renamedTags, tagsUsingNewName } = plan

  if (tagsUsingNewName.length > 0 && !dryRun) {
    throw new Error(
      `new tag name "${to}" is already in use, and no other rename can take merged tags apart; nothing was written. Tags in use: ${formatTags(tagsUsingNewName)}`,
    )
  }

  const notes = dryRun ? notesToWrite : await writeNotes({ plan, context }, logger)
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
    renamed_tags: renamedTags,
    ...(tagsUsingNewName.length > 0 && { already_in_use: tagsUsingNewName }),
    notes: notes.map(({ path }) => path),
  }
}

export const tagRenamer = { renameTag }
