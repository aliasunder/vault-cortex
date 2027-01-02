/** Description text that two or more tool groups state in the same words: the
 *  rules that hold server-wide (path safety, filesystem and index failures, the
 *  note write lock, what a retried write does) and what sibling tools in
 *  different groups share. Text only one group states stays in that group's
 *  module. `formatServedSentencesLine` joins sentences that depend on the
 *  enabled tool set. All of it is built at registration; the text a handler
 *  returns per call is in tool-helpers.ts. tool-surface-snapshot.test.ts fails
 *  when a tool's copy of one of these texts changes, and tool-definitions.test.ts
 *  names the tools that must state some of them. */

import type { VaultConfig } from "../../config.js"
import type { RestoreAvailability } from "../utils/restore-availability.js"
import type { ToolAvailability } from "../utils/tool-availability.js"
import { DEFAULT_DAILY_NOTES_FOLDER } from "../../vault-operations/daily-notes.js"
import { TRASH_NAME_SUFFIX_LIMIT } from "../../vault-operations/vault-filesystem.js"
import { MAX_LISTED_HEADINGS } from "../../obsidian-markdown/headings.js"
import { getExtensionsOfKind } from "../../obsidian-markdown/file-kinds.js"

/** Sentences as one line that starts with a line break. A sentence is "" when
 *  this server does not serve the tool it names. Empty sentences drop out before
 *  the join, so none leaves a leading space or an empty line. */
export const formatServedSentencesLine = (gatedSentences: readonly string[]): string => {
  const servedSentences = gatedSentences.filter(Boolean).join(" ")

  return servedSentences ? `\n${servedSentences}` : ""
}

/** The file kinds vault_search indexes by content; every other file is found by
 *  its name only. vault_search, vault_read_file and vault_list_files all name
 *  them through this one phrase, so their descriptions cannot list different
 *  kinds. The text kind is named by its extensions alone, because the file
 *  tools call any UTF-8 file a text file, and search reads the content of only
 *  these extensions. */
export const SEARCHED_FILE_KINDS_TEXT = `canvases, PDFs, HTML pages (${getExtensionsOfKind("html").join("/")}, visible text), SVG text, scripts (${getExtensionsOfKind("script").join("/")}), and ${getExtensionsOfKind("text").join("/")} files`

/** The clause every non-idempotent note write ends its repeat sentence with. */
export const RETRY_REREAD_CLAUSE =
  "so after a timeout or lost response, re-read the note before retrying"

/** The end of a missing-heading Errors entry, after "the message lists
 *  <headings>;": how the message shortens a long note's list. */
export const HEADING_LIST_CAP_CLAUSE = `past ${MAX_LISTED_HEADINGS}, only the first ${MAX_LISTED_HEADINGS}, marked "(first ${MAX_LISTED_HEADINGS} of N)"`

/** The Errors entry of every tool whose write can leave `---` lines at the
 *  top of a note with no properties. The error carries the ways around it. */
export const OPENING_BLOCK_ERROR_ENTRY =
  "- note would open with a properties block the server cannot keep — the write would leave it with no properties and --- lines at its top; the error says how to avoid it"

/** The Errors entry for a filesystem error, of a tool that opens, writes, moves
 *  or deletes one vault file. The message carries its remedy, so the entry names
 *  none:
 *  - Node's own message has its path made vault-relative and a remedy sentence
 *    appended (coded-error-remedy.ts).
 *  - A refusal the server words in the same form, such as a second spelling of a
 *    name, states its remedy itself. */
export const FILESYSTEM_ERROR_ENTRY =
  "- filesystem error code, such as ENAMETOOLONG — the message says what to do"

/** The Errors entry of a tool that resolves a single note or file path. */
export const PATH_SAFETY_ERROR_ENTRY =
  "- absolute, traversal or hidden path blocked — pass a vault-relative path with no dot-prefixed part"

/** The Errors entry of a tool whose `content` parameter refuses control characters. */
export const CONTENT_CONTROL_CHARACTER_ERROR_ENTRY =
  "- content contains a control character — remove the character the message names"

/** The Errors entry of a tool that adds an entry or a task, which no tool reads
 *  inside a code block. The remedy names the fence's indent because the server
 *  and Obsidian can read a fence indented unlike the opening one differently:
 *  the server ends the block there, and Obsidian opens a new one. */
export const INSIDE_CODE_BLOCK_ERROR_ENTRY =
  "- written line would be inside a code block — close that block where its code ends, its fence indented like the opening one, then retry"

/** The Errors entry of a tool whose path must name a markdown note. */
export const NOTE_EXTENSION_ERROR_ENTRY = "- path must end in .md — add the extension"

/** The Errors entry of a tool whose write lock refused the call, when a plain
 *  retry is the remedy. The lock refuses a second write to a note instead of
 *  queueing it. */
export const CONCURRENT_WRITE_RETRY_ERROR_ENTRY = "- concurrent write in progress — retry"

/** The Errors entry of both move tools for a move that changes nothing. */
export const SAME_PATH_MOVE_ERROR_ENTRY =
  "- source and destination are the same path — pass a different new_path"

/** The Errors entry of both delete tools for an app.json that cannot be read,
 *  since it holds the "Deleted files" setting. */
export const TRASH_CONFIG_ERROR_ENTRY =
  "- cannot read trash config — ask the vault's owner to repair .obsidian/app.json, then retry"

/** The Errors entry of both delete tools for a .trash/ with no free name left.
 *  Each tool words its other trash failure itself, because that entry
 *  says whether a note or a file stays put. */
export const TRASH_COLLISION_ERROR_ENTRY = `- cannot move to trash, ${TRASH_NAME_SUFFIX_LIMIT} collisions in .trash/ — it holds this name and ${TRASH_NAME_SUFFIX_LIMIT} numbered copies; ask the vault's owner to clear old copies, then retry`

/** The Errors entry of both move tools for an index failure. It says that
 *  nothing was written, since a move reads the index before it writes. */
export const MOVE_INDEX_ERROR_ENTRY =
  "- SqliteError — the search index failed and nothing was written; the message says what to do"

/** What both delete tools and both move tools say about the folders pruning keeps. */
export const PRUNE_KEEPS_FOLDER_SENTENCE =
  "prune_empty_folders keeps a folder that holds any file, even a hidden .DS_Store."

/** What both delete tools and vault_move_note say about a folder that pruning
 *  can't remove. */
export const PRUNE_BEST_EFFORT_SENTENCE =
  "Pruning is best-effort: a folder that can't be removed never fails the call."

/** Says how to find a version. It follows words such as "vault_restore_version can
 *  put its text back for up to 30 days" in the texts of the two delete tools,
 *  vault_write_file and vault_get_upload_link. */
export const FIND_VERSION_CLAUSE = " (find the version with vault_list_versions)"

/** What both delete tools say under Obsidian Sync while no tool can restore or
 *  read the deleted text, starting with a space because it follows a sentence. */
export const NO_TOOL_RESTORES_SENTENCE = " No tool puts it back."

/** The Errors entry of a tool that filters by one tag. */
export const EMPTY_TAG_ERROR_ENTRY = '- tag must not be empty — tag is "#" alone; pass the tag name'

/** The listing tools' form of the filesystem entry: one unreadable folder fails the whole
 *  listing, and the caller can list around it. */
export const LISTING_FILESYSTEM_ERROR_ENTRY =
  "- filesystem error code, such as ENAMETOOLONG — the message names the folder it could not read, and what to do; until then, pass a folder outside it"

/** The Errors entry of a listing tool that filters by glob: a glob still
 *  matching at the deadline, or one waiting behind too many others, is refused. */
export const GLOB_TIMEOUT_ERROR_ENTRY =
  "- glob matching timed out — use fewer wildcards within one folder level, or narrow the glob with folder; when the glob is already simple, retry"

/** The Errors entry of a tool that reads stored index rows back through the
 *  parsers in search-helpers.ts: a SQLite engine failure or a row the server
 *  cannot read, both with the remedy appended at the boundary. The entry
 *  names the error classes because SQLite's messages open with no code. */
export const INDEX_ERROR_ENTRY =
  "- SqliteError or IndexIntegrityError — the index failed, not the call; the message says what to do"

/** The entry for a tool whose index query reads no stored row back through
 *  those parsers, so only the engine itself can fail. */
export const INDEX_ENGINE_ERROR_ENTRY =
  "- SqliteError — the index failed, not the call; the message says what to do"

/** The Errors entry of both move tools for a new_path that respells a folder. */
export const FOLDER_LETTER_CASE_ERROR_ENTRY =
  "- cannot change only the letter case of the folder — the message says what to do"

// Text that depends on the server's config: built once at registration, so it
// names defaults and the tools that show the values in use.

/** Protected-path list for tool descriptions. Descriptions are built once at
 *  registration and the daily notes folder is resolved per call, so the text
 *  names that folder's default and the tool whose result shows the folder in
 *  use, not its resolved value. */
export const describeProtectedPaths = (params: {
  config: VaultConfig
  whenToolEnabledText: ToolAvailability["whenToolEnabledText"]
}): string => {
  const { config, whenToolEnabledText } = params

  if (config.protectedPathsOverride) {
    // loadConfig strips trailing slashes from override entries.
    return config.protectedPathsOverride.map((protectedPath) => protectedPath + "/").join(", ")
  }

  const dailyNotePathClause = whenToolEnabledText(
    "vault_get_daily_note",
    "; vault_get_daily_note's path shows the folder in use",
  )
  return `${config.memoryDir}/ and the daily notes folder (${DEFAULT_DAILY_NOTES_FOLDER}/ by default${dailyNotePathClause}; not protected when Obsidian's Daily Notes folder setting is the vault root or blank)`
}

/** How long a version is kept, as "1 day" or "30 days". */
export const formatVersionRetention = ({
  versionHistoryRetentionDays,
}: Pick<VaultConfig, "versionHistoryRetentionDays">): string => {
  const dayWord = versionHistoryRetentionDays === 1 ? "day" : "days"
  return `${versionHistoryRetentionDays} ${dayWord}`
}

/** The move tools' Errors entry for a rename that changes only letter case. Such a
 *  rename waits until the Sync client's list of files no longer holds the old name,
 *  and stops when the name stays listed too long or the list cannot be read.
 *  - It starts with a line break because it joins a list mid-way.
 *  - It is "" on a server that runs no Sync client, which never raises these. */
export const describeLetterCaseSyncErrorEntry = (config: VaultConfig): string => {
  if (!config.obsidianSyncEnabled) return ""
  return `\n- move aborted: Obsidian Sync has not noticed, or its record cannot be read (a case-only rename) — nothing was renamed; the message says what to do.`
}

/** What a tool that can replace or remove text of a note says of the way back,
 *  or "" while no tool can read or restore a version.
 *  - Every such tool gets the same words. They say "an existing note" because one
 *    of these tools, vault_write_note, also creates notes, and a created note has
 *    no earlier text.
 *  - A tool that only adds text leaves the sentence out. */
export const buildEarlierNoteTextSentence = ({
  canRestoreVersions,
  canReadVersions,
}: RestoreAvailability): string => {
  if (canRestoreVersions) {
    return "To take back a change to an existing note, find it with vault_list_versions and put the earlier text back with vault_restore_version."
  }
  if (canReadVersions) {
    return "To see the text a note had before a change, find the change with vault_list_versions and read the text with vault_read_version."
  }
  return ""
}

/** buildEarlierNoteTextSentence as a Behavior bullet, starting with a line break
 *  because it joins a list. */
export const buildEarlierNoteTextEntry = (restoreAvailability: RestoreAvailability): string => {
  const earlierTextSentence = buildEarlierNoteTextSentence(restoreAvailability)
  return earlierTextSentence ? `\n- ${earlierTextSentence}` : ""
}

/** What both move tools say of the other notes a move changes, starting with a
 *  space because it follows a sentence; "" while no tool can read or restore a
 *  version, and each tool then leaves out its whole bullet on taking a move back.
 *  The moved file is left out, because a restore at its old path adds a copy there
 *  and leaves the file at its new path. */
export const buildRelinkedNotesVersionsSentence = ({
  canRestoreVersions,
  canReadVersions,
}: RestoreAvailability): string => {
  if (!canRestoreVersions && !canReadVersions) return ""
  return " The earlier text of the notes whose links it rewrote is in their versions (vault_list_versions)."
}

/** The Errors entry for an unreadable daily-notes.json, starting with a line
 *  break because it joins a list mid-way. It is "" when
 *  resolveEffectiveProtectedPaths (vault-folder-config.ts), which lists the folders
 *  a delete or a move refuses, does not read the file, because DAILY_NOTES_FOLDER
 *  or PROTECTED_PATHS is set. */
export const describeDailyNotesConfigErrorEntry = (config: VaultConfig): string => {
  // DAILY_NOTES_FOLDER set to the vault root loads as "" and still skips the
  // file, so resolveEffectiveProtectedPaths reads it only when the folder is unset.
  const readsDailyNotesConfig =
    !config.protectedPathsOverride && config.dailyNotesFolder === undefined

  if (!readsDailyNotesConfig) return ""
  return `\n- cannot read daily notes config — ask the vault's owner to repair .obsidian/daily-notes.json, or the server's operator to set DAILY_NOTES_FOLDER or PROTECTED_PATHS, then retry`
}
