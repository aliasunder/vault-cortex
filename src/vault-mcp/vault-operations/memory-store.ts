/** The memory store reads, appends to and deletes from the dated-entry files
 *  in the memory folder, and seeds the folder's templates on first boot. */

import { readFile, readdir, mkdir, access } from "node:fs/promises"
import { constants, type Dirent } from "node:fs"
import { join, basename, relative, resolve } from "node:path"
import {
  joinNoteKeepingBlock,
  parseNoteSkippingUnreadableBlock,
  splitNoteKeepingBlock,
  splitPropertiesBlock,
  stringifyNote,
  UnkeepableOpeningBlockError,
} from "../obsidian-markdown/frontmatter.js"
import type { ParsedNote } from "../obsidian-markdown/frontmatter.js"
import {
  assertPathHasNoNul,
  atomicWriteFile,
  checkNewNamesAndCreateParents,
} from "./vault-filesystem.js"
import { findNewNameCollision, readStoredPath } from "./stored-path.js"
import { leadsToServerFolder } from "./server-folders.js"
import type { NewNameCollision } from "./stored-path.js"
import { readWritableStoredPath } from "./writable-folders.js"
import type { WriteLimit } from "./writable-folders.js"
import { readFileOrNull, statOrNull } from "../../utils/fs.js"
import { filterValidSymlinks } from "../../utils/filter-valid-symlinks.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { describeError } from "../../utils/describe-error.js"
import { assertNoControlCharacters } from "../../utils/assert-no-control-characters.js"
import { assertPathWithinMaxLength } from "../../utils/assert-path-within-max-length.js"
import { withFileLock } from "../../utils/file-write-lock.js"
import { isHiddenName } from "../obsidian-markdown/vault-paths.js"
import {
  isDoubledMarkdownFileName,
  memoryEntryLineDate,
  parseMemoryEntries,
  type MemoryEntry,
} from "../obsidian-markdown/memory-entries.js"
import { parseLeadingCallout } from "../obsidian-markdown/callouts.js"
import type { LeadingCallout } from "../obsidian-markdown/callouts.js"
import {
  describeHeadingMissingSuffix,
  findHiddenStartLine,
  findNearMissSection,
  findSection,
  headingWithNewestFirstSuffix,
  listSectionHeadings,
  parseMemoryHeadings,
  parseSections,
  type ParsedSection,
} from "../obsidian-markdown/memory-sections.js"
import { findEndBeforeTrailingComment } from "../obsidian-markdown/headings.js"
import { findLineKinds, splitIntoLines } from "../obsidian-markdown/lines.js"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"

// Refuse a memory write that would remove more than half of an existing file's
// bytes — a catastrophic shrink almost always means the on-disk copy diverged
// (e.g. a skeleton template clobbering real content) rather than a legitimate
// single-entry edit. The 1250-byte floor sits just above the largest empty
// memory template once rendered (Routines in MEMORY_TEMPLATE_SPECS:
// frontmatter, scope callout and headings, no entries), so a file with no
// real content is never guarded, while a file with even one dated entry is.
const SHRINK_FLOOR_BYTES = 1250
const SHRINK_RATIO = 0.5
const guardAgainstShrink = ({
  beforeBytes,
  afterBytes,
  operation,
}: {
  beforeBytes: number
  afterBytes: number
  operation: string
}): void => {
  if (beforeBytes > SHRINK_FLOOR_BYTES && afterBytes < beforeBytes * SHRINK_RATIO) {
    const refusedReductionPercent = (1 - SHRINK_RATIO) * 100
    throw new Error(
      `refusing memory write: ${operation} would shrink content from ${beforeBytes} to ${afterBytes} bytes (>${refusedReductionPercent}% reduction) — the on-disk content has likely diverged from the copy this write was based on`,
    )
  }
}

/** Matches CR/LF anywhere in a string. updateMemory writes an entry and a
 *  section name onto one line each, so it refuses either when this matches. */
const MEMORY_ENTRY_LINE_BREAK_PATTERN = /[\r\n]/

/** True when the text is a real ISO calendar date in bare YYYY-MM-DD form.
 *  fromFormat enforces both the exact shape (zero-padded, rejects timestamps
 *  and week/ordinal forms that the permissive fromISO would accept) and
 *  calendar validity ("2026-02-30" parses as out of range). */
const isValidMemoryEntryDate = (dateText: string): boolean => {
  return DateTime.fromFormat(dateText, "yyyy-MM-dd").isValid
}

/** Thrown by updateMemory and getMemoryEntries when a supplied date fails
 *  isValidMemoryEntryDate — one string so the two sites can't drift.
 *  deleteMemory checks the date's shape only, so it has its own message. */
const INVALID_MEMORY_ENTRY_DATE_MESSAGE =
  "date must be a real ISO calendar date (YYYY-MM-DD, e.g. 2026-07-02)"

const isString = (value: unknown): value is string => typeof value === "string"

/** Matches runs of non-alphanumeric characters (replaced with hyphens in kebab-case). */
const NON_ALPHANUMERIC_RUN_PATTERN = /[^a-z0-9]+/g

/** Matches a leading or trailing hyphen left over after kebab-case replacement. */
const LEADING_TRAILING_HYPHEN_PATTERN = /^-|-$/g

/** Converts a string to kebab-case for use as a tag. */
const toKebabCase = (text: string): string => {
  return text
    .trim()
    .toLowerCase()
    .replace(NON_ALPHANUMERIC_RUN_PATTERN, "-")
    .replace(LEADING_TRAILING_HYPHEN_PATTERN, "")
}

// ── Types ───────────────────────────────────────────────────────

type MemoryHeading = Readonly<{
  level: 1 | 2
  text: string
  entry_count?: number
}>

/** How a memory file's entries may be maintained. Append-only is the layer's
 *  default: entries are never edited or deleted, and corrections arrive as new
 *  dated entries. A file declares `entry-policy: living` in frontmatter when it
 *  is a current-state snapshot (e.g. a Routines file) — there, expired entries
 *  are pruned rather than left as history, so agents must not assume its
 *  timeline is complete. */
export type MemoryEntryPolicy = "append-only" | "living"

/** Resolves a frontmatter `entry-policy` value to a policy, treating anything
 *  other than the explicit "living" opt-in (missing, misspelled, wrong type)
 *  as the append-only default — the safe reading, since append-only forbids
 *  destructive maintenance. */
const entryPolicyFromFrontmatter = (value: unknown): MemoryEntryPolicy => {
  return value === "living" ? "living" : "append-only"
}

export type MemoryFileOutline = Readonly<{
  file: string
  title: string
  bytes: number
  entry_policy: MemoryEntryPolicy
  leading_callout: LeadingCallout | null
  headings: MemoryHeading[]
}>

/** What an updateMemory call did — lets the tool layer tailor its confirmation
 *  (e.g. nudge the caller to fill in a new file's scope callout, or report
 *  that an identical entry already existed and nothing was written). */
type UpdateMemoryOutcome = "created-file" | "created-section" | "appended" | "unchanged"

/** What one updateMemory call writes: the memory file it names and the dated
 *  bullet for the section name the caller sent. */
type MemoryEntryWrite = Readonly<{
  file: string
  filePath: string
  section: string
  bullet: string
  date: string
}>

/** A memory file's text as updateMemory read it under the file's write lock. */
type ExistingMemoryFile = Readonly<{
  content: string
  textBeforeBody: string
  contentLines: readonly string[]
}>

type MemoryStore = Readonly<{
  getMemory: (
    params: { vaultPath: string; file?: string | undefined; section?: string | undefined },
    logger: Logger,
  ) => Promise<string>
  getMemoryEntries: (
    params: {
      vaultPath: string
      file: string
      section?: string | undefined
      onOrAfter?: string | undefined
    },
    logger: Logger,
  ) => Promise<readonly MemoryEntry[]>
  updateMemory: (
    params: {
      vaultPath: string
      file: string
      section: string
      entry: string
      date?: string | undefined
      position?: "top" | "bottom" | undefined
    },
    logger: Logger,
  ) => Promise<UpdateMemoryOutcome>
  listMemoryFiles: (params: { vaultPath: string }, logger: Logger) => Promise<MemoryFileOutline[]>
  listMemoryFileNames: (params: { vaultPath: string }, logger: Logger) => Promise<string[]>
  deleteMemory: (
    params: { vaultPath: string; file: string; section: string; date: string; entry: string },
    logger: Logger,
  ) => Promise<void>
  bootstrapMemoryDir: (params: { vaultPath: string }, logger: Logger) => Promise<void>
}>

// ── Factory ────────────────────────────────────────────────────

export const createMemoryStore = (options: { memoryDir: string } & WriteLimit): MemoryStore => {
  const { memoryDir, writableFolders } = options

  /** Large memory folders must not exhaust file handles by reading every file at once. */
  const memoryReadConcurrency = 16

  /** True for the .md entries the memory layer serves. It leaves out two
   *  kinds of file that memoryFilePath refuses to name, so the no-file read
   *  and the list surfaces never offer them:
   *  - a hidden name;
   *  - a name ending in .md twice. */
  const isVisibleMemoryFile = (filename: string): boolean => {
    return (
      filename.endsWith(".md") && !isHiddenName(filename) && !isDoubledMarkdownFileName(filename)
    )
  }

  /** Refuses a memory folder that a link leads into the server's own files. */
  const assertMemoryFolderAllowed = (vaultPath: string): void => {
    if (!leadsToServerFolder(join(vaultPath, memoryDir))) return
    throw new Error(`memory folder "${memoryDir}" leads to the server's own files`)
  }

  /** Reads the memory folder's direct entries.
   *  - Returns [] when the folder does not exist yet.
   *  - Throws with the folder's vault-relative path on any other failure,
   *    such as a file sitting where the folder belongs. The raw error names
   *    the server's absolute path, so it goes to the log instead. */
  const readMemoryFolderEntries = async (vaultPath: string, logger: Logger): Promise<Dirent[]> => {
    try {
      assertMemoryFolderAllowed(vaultPath)
      return await readdir(join(vaultPath, memoryDir), { withFileTypes: true })
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) return []

      logger.warn("cannot list memory folder", { folder: memoryDir, error: describeError(error) })
      throw new Error(`cannot list memory folder "${memoryDir}"`, { cause: error })
    }
  }

  /** The memory folder's visible .md files as sorted filenames ("Opinions.md").
   *  Reads each folder entry's type, because a folder named "Archive.md"
   *  passes the name test and would fail every read; a symlink is kept only
   *  when it points at a file, as the vault listings do. Returns [] when the
   *  memory folder does not exist. */
  const listVisibleMemoryFilenames = async (
    vaultPath: string,
    logger: Logger,
  ): Promise<string[]> => {
    const folderEntries = await readMemoryFolderEntries(vaultPath, logger)
    const namedFolderEntries = folderEntries.filter((folderEntry) => {
      const isFileOrLink = folderEntry.isFile() || folderEntry.isSymbolicLink()

      return isFileOrLink && isVisibleMemoryFile(folderEntry.name)
    })
    const readableFolderEntries = await filterValidSymlinks({
      entries: namedFolderEntries,
      normalizedRoot: resolve(vaultPath),
      refusesLink: leadsToServerFolder,
      logger,
    })
    return readableFolderEntries.map((folderEntry) => folderEntry.name).toSorted()
  }

  /** Reads a file the listing returned. A failure throws with the file's
   *  vault-relative path; the raw error names the server's absolute path, so
   *  it goes to the log instead. */
  const readListedMemoryFile = async (
    params: { vaultPath: string; filename: string },
    logger: Logger,
  ): Promise<string> => {
    try {
      const filePath = join(params.vaultPath, memoryDir, params.filename)

      if (leadsToServerFolder(filePath)) {
        throw new Error("memory file leads to the server's own files")
      }
      return await readFile(filePath, "utf8")
    } catch (error) {
      logger.warn("cannot read memory file", { file: params.filename, error: describeError(error) })
      throw memoryReadError({ filename: params.filename, error })
    }
  }

  /** Parses a memory file for its listing. A block that is not valid YAML
   *  reads as no properties, as Obsidian reads it, so one broken file does not
   *  hide the others; the refusal is logged with the file. */
  const parseMemoryFileForListing = (
    params: { content: string; filename: string },
    logger: Logger,
  ): ParsedNote => {
    const { data, content, unreadableBlockError } = parseNoteSkippingUnreadableBlock(params.content)

    if (unreadableBlockError) {
      logger.warn("memory file properties block unreadable", {
        file: params.filename,
        error: describeError(unreadableBlockError),
      })
    }
    return { data, content }
  }

  /** Serializes a memory file's edited body under its original properties
   *  block. The refusal of a file that would open with `---` lines is
   *  rethrown naming the file, because a caller asking by bare name cannot
   *  otherwise tell which file it was. */
  const joinMemoryFile = (params: {
    textBeforeBody: string
    body: string
    filename: string
  }): string => {
    try {
      return joinNoteKeepingBlock({ textBeforeBody: params.textBeforeBody, body: params.body })
    } catch (error) {
      if (!(error instanceof UnkeepableOpeningBlockError)) throw error

      throw new UnkeepableOpeningBlockError(
        `memory file "${memoryDir}/${params.filename}": ${error.message}`,
        { cause: error },
      )
    }
  }

  const hiddenMemoryFileMessage = (file: string): string => {
    return `memory file must not start with a dot: "${file}" would be a hidden file`
  }

  const memoryReadError = (params: { filename: string; error: unknown }): Error => {
    return new Error(`cannot read memory file "${memoryDir}/${params.filename}"`, {
      cause: params.error,
    })
  }

  // A memory file is a bare name, never a path, and every memory path built
  // from a caller's name goes through this one check:
  // - a separator would let a name like "../../outside" escape the memory
  //   directory (and the vault);
  // - a hidden name would create a hidden file, left out of listings and the
  //   index (Obsidian also ignores dot-prefixed names); memory paths are
  //   joined directly, so resolveSafePath's hidden-path guard never sees them;
  // - a name ending in .md, in any letter case, already carries the
  //   extension and would get a second one, creating "Opinions.md.md" beside
  //   "Opinions.md".
  const memoryFilePath = (vaultPath: string, file: string): string => {
    if (file.includes("/") || file.includes("\\")) {
      throw new Error(`memory file must be a bare name without path separators: "${file}"`)
    }
    if (isHiddenName(file)) {
      throw new Error(hiddenMemoryFileMessage(file))
    }
    if (file.toLowerCase().endsWith(".md")) {
      throw new Error(`memory file must be named without .md: "${file}"`)
    }
    return join(vaultPath, memoryDir, `${file}.md`)
  }

  // Builds the path an update or delete locks and writes, and refuses a
  // memory path longer than any filesystem accepts:
  // - withFileLock (utils/file-write-lock.ts) case-folds its key, which takes
  //   more than linear time on some crafted names, so the check runs before
  //   the lock sees the path;
  // - memoryFilePath's refusals and join run first, in linear time, so a
  //   name with a separator keeps its own message;
  // - the check measures and quotes the vault-relative path, as the other
  //   memory errors do, so the refusal never shows the vault's location.
  // Reads take no lock, and fold a name only once the filesystem has found an
  // entry under it, so they skip the check.
  const memoryWritePath = (vaultPath: string, file: string): string => {
    const filePath = memoryFilePath(vaultPath, file)
    assertPathWithinMaxLength(`${memoryDir}/${file}.md`)
    return filePath
  }

  /** Refuses a memory path the write limit does not allow. With no limit it
   *  checks nothing, because MEMORY_DIR can be a hidden folder, which
   *  readWritableStoredPath refuses. The walk reaches the disk before a read
   *  could wrap its error, so a NUL character is refused here. */
  const assertWithinWriteLimit = async (params: {
    vaultPath: string
    fullPath: string
  }): Promise<void> => {
    if (!writableFolders) return
    assertPathHasNoNul(relative(resolve(params.vaultPath), params.fullPath))
    await readWritableStoredPath({ ...params, writableFolders })
  }

  /** The folder the vault already has in place of a missing memory folder,
   *  when the two names differ only in letter case. */
  const findMemoryFolderCollision = async (vaultPath: string): Promise<NewNameCollision | null> => {
    const storedPath = await readStoredPath({
      rootPath: vaultPath,
      fullPath: join(vaultPath, memoryDir),
    })
    return findNewNameCollision({ rootPath: vaultPath, storedPath })
  }

  type MemoryTemplateSpec = {
    fileName: string
    title: string
    tag: string
    entryPolicy: MemoryEntryPolicy
    related: string[]
    scope: string
    sections: string[]
  }

  // SHRINK_FLOOR_BYTES must stay above the largest of these templates once
  // rendered, so a template that grows past it needs the floor raised.
  const MEMORY_TEMPLATE_SPECS: readonly MemoryTemplateSpec[] = [
    {
      fileName: "Me",
      title: "Me",
      tag: "identity",
      entryPolicy: "append-only",
      related: ["Opinions", "Principles", "Routines", "Agents"],
      scope: [
        "> [!info] Scope of this file",
        "> **Contains:** Identity, interests, and durable context about the user — who they are, what they're into, situational facts.",
        "> **Does NOT contain:** Opinions or preferences (→ Opinions), guiding principles (→ Principles), recurring routines (→ Routines), directives for AI agents (→ Agents).",
        '> **Section structure:** H2 sections grouped by theme, each suffixed "(newest first)".',
        "> **Convention:** append newest first; never overwrite dated entries; ISO dates only. Entry policy: append-only (declared in frontmatter).",
      ].join("\n"),
      sections: ["Identity (newest first)", "Interests (newest first)", "Context (newest first)"],
    },
    {
      fileName: "Opinions",
      title: "Opinions",
      tag: "opinions",
      entryPolicy: "append-only",
      related: ["Principles", "Me", "Agents"],
      scope: [
        "> [!info] Scope of this file",
        "> **Contains:** Evolving views on tools, patterns, methods, and processes — stances that may shift over time.",
        "> **Does NOT contain:** Stable values or decision heuristics (→ Principles), identity or interests (→ Me), directives for AI agents (→ Agents).",
        '> **Section structure:** H2 sections by topic, each suffixed "(newest first)".',
        "> **Convention:** append newest first; never overwrite dated entries; ISO dates only. Entry policy: append-only (declared in frontmatter).",
      ].join("\n"),
      sections: [
        "Tools and workflows (newest first)",
        "Code patterns (newest first)",
        "Communication preferences (newest first)",
      ],
    },
    {
      fileName: "Principles",
      title: "Principles",
      tag: "principles",
      entryPolicy: "append-only",
      related: ["Opinions", "Me", "Agents"],
      scope: [
        "> [!info] Scope of this file",
        "> **Contains:** Stable values, decision heuristics, and non-negotiables — how the user thinks and what they hold firm.",
        "> **Does NOT contain:** Evolving opinions on tools or methods (→ Opinions), identity facts (→ Me), directives for AI agents (→ Agents).",
        '> **Section structure:** H2 sections by theme, each suffixed "(newest first)".',
        "> **Convention:** append newest first; never overwrite dated entries; ISO dates only. Entry policy: append-only (declared in frontmatter).",
      ].join("\n"),
      sections: [
        "Decision heuristics (newest first)",
        "Working style (newest first)",
        "Non-negotiables (newest first)",
      ],
    },
    {
      fileName: "Routines",
      title: "Routines",
      tag: "routines",
      entryPolicy: "living",
      related: ["Me", "Agents"],
      scope: [
        "> [!info] Scope of this file",
        "> **Contains:** Active commitments, upcoming plans, recurring rhythms, and recent-past events kept for context — the time-sensitive logistics of the user's current life. A **current-state snapshot**, not a history ledger.",
        "> **Does NOT contain:** One-off events or reference material, identity facts (→ Me), principles (→ Principles), directives for AI agents (→ Agents).",
        '> **Section structure:** H2 sections by cadence, each suffixed "(newest first)".',
        "> **Convention:** append newest first; ISO dates only. Entry policy: **living** (declared in frontmatter) — a deliberate exception to the memory layer's append-only default. When an Upcoming or Active commitments entry expires, delete it and, if the outcome is worth keeping, append it to Recent past. Recent past entries are dated history and are not pruned.",
      ].join("\n"),
      sections: [
        "Active commitments (newest first)",
        "Upcoming (newest first)",
        "Daily/weekly rhythm (newest first)",
        "Recent past (newest first)",
      ],
    },
    {
      fileName: "Agents",
      title: "Agents",
      tag: "agents",
      entryPolicy: "append-only",
      related: ["Me", "Principles", "Opinions", "Routines"],
      scope: [
        "> [!info] Scope of this file",
        "> **Contains:** Directives for AI agents working with the user — how to communicate, how to run work, and how to verify and scope changes. The subject of every entry is *agent behavior*; if an entry states a fact about the user, it belongs in another memory file.",
        "> **Does NOT contain:** Identity facts (→ Me), the user's values (→ Principles), their evolving stances on tools (→ Opinions), current-life logistics (→ Routines).",
        '> **Section structure:** H2 sections by domain, each suffixed "(newest first)".',
        "> **Convention:** append newest first; never overwrite dated entries; ISO dates only. Entry policy: append-only (declared in frontmatter).",
      ].join("\n"),
      sections: [
        "Communication (newest first)",
        "Working style (newest first)",
        "Verification & scope (newest first)",
      ],
    },
  ]

  /** Renders a memory template with the current timestamp so bootstrapped files
   *  carry a `created` property from the moment the server first seeds them. */
  const renderMemoryTemplate = (
    spec: MemoryTemplateSpec,
    created: string,
  ): { fileName: string; content: string } => {
    return {
      fileName: spec.fileName,
      content: [
        "---",
        `title: ${spec.title}`,
        `created: ${created}`,
        "type: profile",
        `entry-policy: ${spec.entryPolicy}`,
        "tags:",
        "  - memory",
        `  - ${spec.tag}`,
        "related:",
        ...spec.related.map((sibling) => `  - "[[${memoryDir}/${sibling}]]"`),
        "---",
        "",
        `# ${spec.title}`,
        "",
        spec.scope,
        "",
        ...spec.sections.flatMap((section) => [`## ${section}`, ""]),
      ].join("\n"),
    }
  }

  /** Reads one memory file by bare name.
   *  - Returns null when no file is there. That covers nothing at the path, a
   *    memory folder that is itself a file, and a folder named like the file.
   *  - A file stored under a hidden name gets memoryFilePath's
   *    hidden-file refusal, which quotes the name as sent.
   *  - Any other failure throws with the file's vault-relative path. The raw
   *    error names the server's absolute path, so it goes to the log instead.
   *    The thrown error carries no Node error code, so the tool layer's
   *    remedy hints for coded errors (coded-error-remedy.ts) leave it alone. */
  const readMemoryFileOrNull = async (
    params: { vaultPath: string; file: string },
    logger: Logger,
  ): Promise<string | null> => {
    const filePath = memoryFilePath(params.vaultPath, params.file)
    const filename = `${params.file}.md`
    const readStoredFileName = async (): Promise<string | undefined> => {
      try {
        assertMemoryFolderAllowed(params.vaultPath)
        // The caller sends only the file's name; MEMORY_DIR, the server's
        // setting, names the folders, so the walk starts at the memory folder
        // and lists no folder above it.
        const { names: storedNames } = await readStoredPath({
          rootPath: join(params.vaultPath, memoryDir),
          fullPath: filePath,
        })
        return storedNames.at(-1)
      } catch (error) {
        logger.warn("cannot read memory file", { file: filename, error: describeError(error) })
        throw memoryReadError({ filename, error })
      }
    }

    // memoryFilePath refuses a hidden name as sent. Some mounts open one entry
    // under several spellings (stored-path.ts), so a visible name can open a
    // hidden file, and the name the file is stored under is checked too.
    const storedFileName = await readStoredFileName()

    if (storedFileName && isHiddenName(storedFileName)) {
      throw new Error(hiddenMemoryFileMessage(params.file))
    }

    try {
      return await readFileOrNull(filePath)
    } catch (error) {
      logger.warn("cannot read memory file", { file: filename, error: describeError(error) })
      throw memoryReadError({ filename, error })
    }
  }

  /** Like readMemoryFileOrNull, but a missing file throws the vault-relative
   *  not-found error. */
  const readMemoryFile = async (
    params: { vaultPath: string; file: string },
    logger: Logger,
  ): Promise<string> => {
    const content = await readMemoryFileOrNull(params, logger)

    if (content === null) {
      throw new Error(`memory file not found: "${memoryDir}/${params.file}.md"`)
    }
    return content
  }

  /** Resolves a named H2 section. When none matches, it throws with the
   *  file's headings and names a heading that lacks only the "(newest first)"
   *  suffix. Shared so the section, entries, and delete reads resolve a
   *  section name by the same rules. */
  const resolveSection = ({
    lines,
    section,
    file,
  }: {
    lines: readonly string[]
    section: string
    file: string
  }): ParsedSection => {
    const sections = parseSections(lines)
    const match = findSection(sections, section)

    if (match) return match

    const missingSuffixSentence = describeHeadingMissingSuffix(sections, section)
    const notFoundSentences = [
      `section not found: "${section}" in ${memoryDir}/${file}.md.`,
      missingSuffixSentence,
      `Available sections: ${listSectionHeadings(sections)}`,
    ]
    throw new Error(notFoundSentences.filter(Boolean).join(" "))
  }

  /** Builds a new memory file with frontmatter, H1 title, H2 section, and initial entry. */
  const buildNewMemoryFile = (params: {
    fileName: string
    sectionHeading: string
    bullet: string
  }): string => {
    const created = DateTime.now().toISO()
    const frontmatter = {
      title: params.fileName,
      type: "profile",
      // Programmatically-created files get the safe default; a user opts a
      // file into "living" by editing the property deliberately.
      "entry-policy": "append-only",
      tags: ["memory", toKebabCase(params.fileName)],
      created,
    }

    // New file names have no known scope, so seed a placeholder for the caller.
    // Known bootstrap files use the scopes in MEMORY_TEMPLATE_SPECS.
    const body = [
      "",
      `# ${params.fileName}`,
      "",
      "> [!info] Scope of this file",
      "> **Contains:** (describe what belongs in this file — and what doesn't)",
      "> **Convention:** append newest first; never overwrite dated entries; ISO dates only.",
      "",
      `## ${params.sectionHeading}`,
      params.bullet,
      "",
    ].join("\n")
    return stringifyNote(body, frontmatter)
  }

  /** Refuses an entry that would be inside a fenced code block, where no memory
   *  tool reads one. A comment needs no check, because a new entry already goes
   *  above one that never closes. */
  const assertEntryOutsideCode = ({
    editedLines,
    entryLineIndex,
    file,
  }: {
    editedLines: readonly string[]
    entryLineIndex: number
    file: string
  }): void => {
    if (findLineKinds(editedLines)[entryLineIndex] !== "code") return

    throw new Error(
      `entry not added: in "${memoryDir}/${file}.md" it would be inside a code block that is not closed above it`,
    )
  }

  /** Refuses an entry whose code or %% comment holds what reads as another
   *  dated entry or H2 section, because one call deletes one entry. */
  const assertHoldsNoOtherEntryOrSection = ({
    lines,
    entry,
  }: {
    lines: readonly string[]
    entry: MemoryEntry
  }): void => {
    const hiddenStartLine = findHiddenStartLine({ lines, entry })

    if (hiddenStartLine === undefined) return

    // The refusal is logged and the caller did not send the hidden text, so the
    // message gives its place and not its words. The bullet is the entry's line 1.
    const lineInEntry = hiddenStartLine - entry.startLine + 1
    throw new Error(
      `nothing was deleted: code or a comment in the entry holds another entry or section, at line ${lineInEntry} of the entry`,
    )
  }

  // ── Exported functions ──────────────────────────────────────────

  const getMemory: MemoryStore["getMemory"] = async (params, logger) => {
    if (!params.file) {
      const mdFiles = await listVisibleMemoryFilenames(params.vaultPath, logger)
      const contents = await mapWithConcurrency({
        items: mdFiles,
        concurrency: memoryReadConcurrency,
        mapper: async (filename) => {
          const raw = await readListedMemoryFile({ vaultPath: params.vaultPath, filename }, logger)
          return splitPropertiesBlock(raw).body.trim()
        },
      })
      logger.info("get memory", { mode: "all", fileCount: mdFiles.length })
      return contents.join("\n\n---\n\n")
    }

    const raw = await readMemoryFile({ vaultPath: params.vaultPath, file: params.file }, logger)
    const fileBody = splitPropertiesBlock(raw).body

    if (!params.section) {
      logger.info("get memory", { mode: "file", file: params.file })
      return fileBody.trim()
    }

    const lines = splitIntoLines(fileBody)
    const match = resolveSection({ lines, section: params.section, file: params.file })

    // Extract only the lines between this heading and the next
    const body = lines.slice(match.bodyStartLine, match.bodyEndLine).join("\n").trim()
    logger.info("get memory", {
      mode: "section",
      file: params.file,
      section: params.section,
    })
    return body
  }

  const getMemoryEntries: MemoryStore["getMemoryEntries"] = async (params, logger) => {
    const { onOrAfter } = params

    if (onOrAfter && !isValidMemoryEntryDate(onOrAfter)) {
      throw new Error(INVALID_MEMORY_ENTRY_DATE_MESSAGE)
    }

    const raw = await readMemoryFile({ vaultPath: params.vaultPath, file: params.file }, logger)
    const lines = splitIntoLines(splitPropertiesBlock(raw).body)

    // A named section reads the entries of the first H2 whose text matches,
    // the same section the section read, update and delete resolve; a later
    // H2 with the same text is skipped. An omitted section reads every entry
    // in the file.
    const scopedEntries = params.section
      ? resolveSection({ lines, section: params.section, file: params.file }).entries
      : parseMemoryEntries(lines)

    // YYYY-MM-DD strings sort lexicographically in chronological order;
    // onOrAfter is validated above, and entry dates are YYYY-MM-DD by construction.
    const filteredEntries = onOrAfter
      ? scopedEntries.filter((entry) => entry.date >= onOrAfter)
      : scopedEntries

    logger.info("get memory entries", {
      file: params.file,
      section: params.section ?? null,
      onOrAfter,
      totalInScope: scopedEntries.length,
      returned: filteredEntries.length,
    })

    return filteredEntries
  }

  /** Runs under the file's write lock, after the read found no file there. */
  const createMemoryFile = async (
    params: { vaultPath: string; entryWrite: MemoryEntryWrite },
    logger: Logger,
  ): Promise<"created-file"> => {
    const { file, filePath, section, bullet, date } = params.entryWrite
    const sectionHeading = headingWithNewestFirstSuffix(section)

    // The read reports a folder at the path as no file. The write below
    // renames over the path, which would replace a symlink that points
    // at a folder, so the write stops when the path leads to anything
    // but a file.
    const occupant = await statOrNull(filePath)

    if (occupant && !occupant.isFile()) {
      throw new Error(`cannot write memory file "${memoryDir}/${file}.md": that path is not a file`)
    }

    const folderCollision = await findMemoryFolderCollision(params.vaultPath)

    // Checked apart from checkNewNamesAndCreateParents, whose
    // message tells the caller to use the other spelling. The caller cannot
    // name the folder, which is a server setting.
    if (folderCollision) {
      throw new Error(
        `cannot create memory folder "${memoryDir}": the vault already has "${folderCollision.existingPath}"`,
      )
    }

    try {
      // The returned advisories go unused, because they can name the memory
      // folder, a server setting the caller can't change. The tool layer
      // describes the file's own name.
      await checkNewNamesAndCreateParents({
        vaultPath: params.vaultPath,
        fullPath: filePath,
      })
    } catch (error) {
      // The folder is server configuration (MEMORY_DIR), so anything in
      // its way is the vault owner's to fix, not the caller's. mkdir
      // reports a file at the folder's own path as EEXIST, a file at a
      // folder above it as ENOTDIR, and a broken symlink at its path as
      // ENOENT:
      // - those failures are wrapped without their code, because the tool
      //   layer's remedy hints for those codes (coded-error-remedy.ts)
      //   tell the caller to choose another path or to retry; the memory
      //   tools' Errors entry names the owner's fix instead;
      // - other failures pass through unchanged. The tool layer appends its
      //   remedy hint to one with a code, and the refusals of a new name
      //   have no code and state their own remedy.
      const folderPathBlocked =
        isErrnoException(error, "EEXIST") ||
        isErrnoException(error, "ENOTDIR") ||
        isErrnoException(error, "ENOENT")

      if (!folderPathBlocked) throw error

      logger.warn("cannot create memory folder", {
        folder: memoryDir,
        error: describeError(error),
      })
      throw new Error(`cannot create memory folder "${memoryDir}"`, { cause: error })
    }

    const content = buildNewMemoryFile({
      fileName: file,
      sectionHeading,
      bullet,
    })
    await atomicWriteFile({ filePath, content }, logger)
    logger.info("created memory file", {
      file,
      section: sectionHeading,
      date,
      outcome: "created-file",
      beforeBytes: 0,
      afterBytes: Buffer.byteLength(content, "utf8"),
    })
    return "created-file"
  }

  /** Runs under the file's write lock when no section in the file has the
   *  caller's name. It refuses a name that matches a heading lacking
   *  "(newest first)", or that nearly matches an existing heading; otherwise
   *  the section goes at the end of the file. */
  const addMemorySection = async (
    params: {
      entryWrite: MemoryEntryWrite
      existingFile: ExistingMemoryFile
      sections: readonly ParsedSection[]
    },
    logger: Logger,
  ): Promise<"created-section"> => {
    const { file, filePath, section, bullet, date } = params.entryWrite
    const { content: existingContent, textBeforeBody, contentLines } = params.existingFile
    const { sections } = params

    // A heading that differs from the name only by the missing suffix is the
    // section the caller means.
    // - Creating "<name> (newest first)" beside it would split one section in
    //   two, so the caller adds the suffix first.
    // - The near-miss check below also catches this heading but does not name
    //   the suffix, so this check runs first.
    const missingSuffixSentence = describeHeadingMissingSuffix(sections, section)

    if (missingSuffixSentence) {
      throw new Error(
        `section not created: "${section}" names an existing section. ${missingSuffixSentence} Existing sections: ${listSectionHeadings(sections)}`,
      )
    }

    // A name that is a mangled form of an existing heading (an HTML entity
    // such as "&amp;", a typo, extra spacing) is the section the caller means.
    // - Creating it would split the file into near-duplicate sections, and
    //   the new entry would be unreachable through the real heading.
    // - The store refuses the name and lists both headings, so the caller can
    //   pick the existing one.
    const nearMiss = findNearMissSection(sections, section)

    if (nearMiss) {
      throw new Error(
        `section not created: "${section}" is nearly identical to existing section "${nearMiss.heading}". Existing sections: ${listSectionHeadings(sections)}`,
      )
    }

    const sectionHeading = headingWithNewestFirstSuffix(section)

    // The section goes above a trailing %% comment block. Below a comment
    // that never closes, it would be inside the comment, where neither the
    // memory tools nor Obsidian read it, and each retry would add another.
    const insertIndex = findEndBeforeTrailingComment(contentLines)
    const sectionLines = [`## ${sectionHeading}`, bullet]

    // - Above a comment block, the insert point is also above the block's
    //   blank lines, so the heading needs a blank line of its own.
    // - At the end of a body that ends in a line break, the empty last line
    //   from splitIntoLines is that blank line.
    // - A body with no final line break gets the heading on the next line.
    const isAboveCommentBlock = insertIndex < contentLines.length
    const insertedLines = isAboveCommentBlock ? ["", ...sectionLines] : sectionLines
    const editedLines = contentLines.toSpliced(insertIndex, 0, ...insertedLines)
    const entryLineIndex = insertIndex + insertedLines.indexOf(bullet)
    assertEntryOutsideCode({ editedLines, entryLineIndex, file })

    const serialized = joinMemoryFile({
      body: editedLines.join("\n"),
      textBeforeBody,
      filename: `${file}.md`,
    })
    const beforeBytes = Buffer.byteLength(existingContent, "utf8")
    const afterBytes = Buffer.byteLength(serialized, "utf8")
    guardAgainstShrink({ beforeBytes, afterBytes, operation: "creating memory section" })
    await atomicWriteFile({ filePath, content: serialized }, logger)
    logger.info("created memory section", {
      file,
      section: sectionHeading,
      date,
      outcome: "created-section",
      beforeBytes,
      afterBytes,
    })
    return "created-section"
  }

  /** Runs under the file's write lock. An identical dated bullet already in
   *  the section means nothing is written. */
  const appendMemoryEntry = async (
    params: {
      entryWrite: MemoryEntryWrite
      existingFile: ExistingMemoryFile
      match: ParsedSection
      position: "top" | "bottom"
    },
    logger: Logger,
  ): Promise<"appended" | "unchanged"> => {
    const { file, filePath, section, bullet, date } = params.entryWrite
    const { content: existingContent, textBeforeBody, contentLines } = params.existingFile
    const { match, position } = params

    // An exact duplicate means the entry already landed, typically from an
    // MCP client retrying after a gateway timeout. The same bullet under a
    // different heading is a distinct entry and does not suppress the append.
    const isDuplicate = match.entries.some((entry) => contentLines[entry.startLine] === bullet)

    if (isDuplicate) {
      logger.info("memory entry unchanged", {
        file,
        section,
        date,
        outcome: "unchanged",
      })
      return "unchanged"
    }

    // Where the new bullet goes:
    // - "top": before the first existing entry (newest-first ordering).
    // - "bottom": at bodyEndLine, which parseHeadings puts at the next H1 or
    //   H2 heading, or for the file's last section at its end or before a
    //   trailing %% comment block. That lands below any ### subsection in
    //   the section, which the last entry's endLine can sit above.
    // - A section with no entries takes bodyEndLine for both positions.
    const topInsertIndex = match.entries.at(0)?.startLine ?? match.bodyEndLine
    const bottomInsertIndex = match.bodyEndLine
    const insertIndex = position === "top" ? topInsertIndex : bottomInsertIndex

    const editedLines = contentLines.toSpliced(insertIndex, 0, bullet)
    assertEntryOutsideCode({ editedLines, entryLineIndex: insertIndex, file })

    const serialized = joinMemoryFile({
      body: editedLines.join("\n"),
      textBeforeBody,
      filename: `${file}.md`,
    })
    const beforeBytes = Buffer.byteLength(existingContent, "utf8")
    const afterBytes = Buffer.byteLength(serialized, "utf8")
    guardAgainstShrink({ beforeBytes, afterBytes, operation: "updating memory entry" })
    await atomicWriteFile({ filePath, content: serialized }, logger)
    logger.info("updated memory", {
      file,
      section,
      date,
      outcome: "appended",
      beforeBytes,
      afterBytes,
    })
    return "appended"
  }

  /** Adds one dated entry to a memory section under the file's write lock and
   *  returns what it did:
   *  - "created-file": the file was missing, so it was created with the section;
   *  - "created-section": the file had no such section, so one was added;
   *  - "appended": the entry was added to the existing section;
   *  - "unchanged": the section already held the same dated entry. */
  const updateMemory: MemoryStore["updateMemory"] = async (params, logger) => {
    // updateMemory writes an entry as one dated bullet line. A multiline entry
    // would write a block that neither appendMemoryEntry's duplicate check nor
    // deleteMemory's exact line match can ever see — reject loudly at the boundary
    // instead of writing an entry the memory tools can't detect or delete.
    if (MEMORY_ENTRY_LINE_BREAK_PATTERN.test(params.entry)) {
      throw new Error(
        "entry must be a single line: memory entries are single dated bullets — collapse newlines or append multiple entries",
      )
    }

    // An omitted date is fine (it defaults to today below); anything supplied
    // that isn't a real bare YYYY-MM-DD date (a line break, a timestamp, free
    // text, an impossible calendar value) would corrupt the bullet the same
    // way a multiline entry does. The check compares with undefined because an
    // empty string is a supplied date, and an invalid one.
    if (params.date !== undefined && !isValidMemoryEntryDate(params.date)) {
      throw new Error(INVALID_MEMORY_ENTRY_DATE_MESSAGE)
    }

    // A section name with a line break would write a corrupted multi-line
    // "## heading" that findSection can never match again — every subsequent
    // call would append yet another broken section instead of reaching the
    // duplicate guard, so reject it at the boundary like entry and date.
    if (MEMORY_ENTRY_LINE_BREAK_PATTERN.test(params.section)) {
      throw new Error(
        "section must be a single line: section names become H2 headings — remove line breaks",
      )
    }

    assertNoControlCharacters(params.entry, "entry")
    assertNoControlCharacters(params.section, "section")

    const filePath = memoryWritePath(params.vaultPath, params.file)

    // Serialize the read-modify-write so concurrent appends to the same file
    // don't clobber each other's entries (lost update).
    return withFileLock(filePath, async () => {
      await assertWithinWriteLimit({ vaultPath: params.vaultPath, fullPath: filePath })

      const date = params.date ?? DateTime.now().toISODate()
      const position = params.position ?? "top"
      const bullet = `- **${date}**: ${params.entry}`

      const existingContent = await readMemoryFileOrNull(
        { vaultPath: params.vaultPath, file: params.file },
        logger,
      )

      const entryWrite = { file: params.file, filePath, section: params.section, bullet, date }

      if (existingContent === null) {
        return createMemoryFile({ vaultPath: params.vaultPath, entryWrite }, logger)
      }

      const { textBeforeBody, body } = splitNoteKeepingBlock(existingContent)
      const existingFile = {
        content: existingContent,
        textBeforeBody,
        contentLines: splitIntoLines(body),
      }
      const sections = parseSections(existingFile.contentLines)
      const match = findSection(sections, params.section)

      if (!match) return addMemorySection({ entryWrite, existingFile, sections }, logger)
      return appendMemoryEntry({ entryWrite, existingFile, match, position }, logger)
    })
  }

  const listMemoryFiles: MemoryStore["listMemoryFiles"] = async (params, logger) => {
    const mdFiles = await listVisibleMemoryFilenames(params.vaultPath, logger)
    const outlines = await mapWithConcurrency({
      items: mdFiles,
      concurrency: memoryReadConcurrency,
      mapper: async (filename) => {
        const raw = await readListedMemoryFile({ vaultPath: params.vaultPath, filename }, logger)
        const parsed = parseMemoryFileForListing({ content: raw, filename }, logger)
        const name = basename(filename, ".md")
        const title = isString(parsed.data.title) ? parsed.data.title : name
        const lines = splitIntoLines(parsed.content)
        const leadingCallout = parseLeadingCallout(lines)

        const headings: MemoryHeading[] = parseMemoryHeadings(lines).map((parsedHeading) => {
          return parsedHeading.level === 1
            ? { level: 1 as const, text: parsedHeading.heading }
            : {
                level: 2 as const,
                text: parsedHeading.heading,
                entry_count: parsedHeading.entries.length,
              }
        })

        const bytes = Buffer.byteLength(raw, "utf8")
        return {
          file: name,
          title,
          bytes,
          entry_policy: entryPolicyFromFrontmatter(parsed.data["entry-policy"]),
          leading_callout: leadingCallout,
          headings,
        }
      },
    })

    logger.info("listed memory files", { count: outlines.length })
    return outlines
  }

  /** Lists memory file names (without .md), sorted. Cheap by design — a
   *  readdir, filter, and symlink check with no file-content reads or parsing
   *  — so it's safe to call on a hot path like prompt-arg autocomplete, which
   *  fires per keystroke. */
  const listMemoryFileNames: MemoryStore["listMemoryFileNames"] = async (params, logger) => {
    const mdFiles = await listVisibleMemoryFilenames(params.vaultPath, logger)
    const names = mdFiles.map((filename) => basename(filename, ".md"))
    logger.debug("listed memory file names", { count: names.length })
    return names
  }

  const deleteMemory: MemoryStore["deleteMemory"] = async (params, logger) => {
    const targetBullet = `- **${params.date}**: ${params.entry}`

    // The entry parser decides which lines a delete can match, so the bullet
    // built from params.date must parse back to exactly params.date. That
    // test refuses:
    // - a date of another shape, which can never match an entry;
    // - a date followed by entry text, such as "2026-07-02**: x", which builds
    //   "- **2026-07-02**: x**: …" and parses back as 2026-07-02.
    // It passes an impossible date that a hand edit can leave in a file, such
    // as 2026-02-30, because the parser checks the date's shape only.
    if (memoryEntryLineDate(targetBullet) !== params.date) {
      throw new Error("date must be YYYY-MM-DD (e.g. 2026-07-02)")
    }

    const filePath = memoryWritePath(params.vaultPath, params.file)

    // Serialize with concurrent updates/deletes to the same file so the
    // read-modify-write can't be interleaved and lose a write.
    return withFileLock(filePath, async () => {
      await assertWithinWriteLimit({ vaultPath: params.vaultPath, fullPath: filePath })

      const raw = await readMemoryFile({ vaultPath: params.vaultPath, file: params.file }, logger)
      const { textBeforeBody, body } = splitNoteKeepingBlock(raw)
      const lines = splitIntoLines(body)
      const match = resolveSection({ lines, section: params.section, file: params.file })

      const matchingEntries = match.entries.filter(
        (entry) => lines[entry.startLine] === targetBullet,
      )

      if (matchingEntries.length > 1) {
        throw new Error(
          `ambiguous: ${matchingEntries.length} entries match (${params.date}, "${params.entry}") under ## ${match.heading} in ${memoryDir}/${params.file}.md`,
        )
      }

      const [matchedEntry] = matchingEntries

      if (!matchedEntry) {
        throw new Error(
          `no entry matching (${params.date}, "${params.entry}") under ## ${match.heading} in ${memoryDir}/${params.file}.md`,
        )
      }

      assertHoldsNoOtherEntryOrSection({ lines, entry: matchedEntry })

      // Remove the matched entry's full span (bullet + continuation lines),
      // not just the bullet — leaving continuations would fold them into the
      // preceding entry's text. The span ends where the memory reads end the
      // entry, so a following ### subsection stays, and so do the blank lines
      // on both sides of the entry.
      const updatedLines = [
        ...lines.slice(0, matchedEntry.startLine),
        ...lines.slice(matchedEntry.endLine),
      ]

      const newContent = updatedLines.join("\n")
      const serialized = joinMemoryFile({
        body: newContent,
        textBeforeBody,
        filename: `${params.file}.md`,
      })
      const beforeBytes = Buffer.byteLength(raw, "utf8")
      const afterBytes = Buffer.byteLength(serialized, "utf8")
      guardAgainstShrink({ beforeBytes, afterBytes, operation: "deleting memory entry" })
      await atomicWriteFile({ filePath, content: serialized }, logger)
      logger.info("deleted memory entry", {
        file: params.file,
        section: params.section,
        date: params.date,
        beforeBytes,
        afterBytes,
      })
    })
  }

  /** Idempotent — seeds the memory directory with template files on first boot. */
  const bootstrapMemoryDir: MemoryStore["bootstrapMemoryDir"] = async (params, logger) => {
    const dirPath = join(params.vaultPath, memoryDir)
    try {
      await access(dirPath, constants.F_OK)
      return
    } catch (error) {
      if (!isErrnoException(error, "ENOENT")) throw error
    }

    if (leadsToServerFolder(dirPath)) {
      logger.warn("memory templates not written: the folder leads to the server's own files", {
        memoryDir,
      })
      return
    }

    const folderCollision = await findMemoryFolderCollision(params.vaultPath)

    // The templates would land in a second spelling of a folder the vault has,
    // and Obsidian Sync would save them over that folder's same-named notes.
    if (folderCollision) {
      logger.warn("memory templates not written: the vault has the folder in another letter case", {
        memoryDir,
        existingFolder: folderCollision.existingPath,
      })
      return
    }

    const anyTemplatePath = memoryFilePath(params.vaultPath, "Me")

    // The write limit can leave the memory folder out, or a link on the way to
    // it can lead outside the folders that can be written. The templates share
    // one folder, so checking one path covers them all. A refusal leaves them
    // out and lets the server start.
    try {
      await assertWithinWriteLimit({ vaultPath: params.vaultPath, fullPath: anyTemplatePath })
    } catch (error) {
      logger.info("memory templates not written: the folder cannot be written", {
        memoryDir,
        error: describeError(error),
      })
      return
    }

    // A plain mkdir is enough, because this runs at startup, before a tool call
    // can create another spelling.
    await mkdir(dirPath, { recursive: true })

    const created = DateTime.now().toISO()
    const templates = MEMORY_TEMPLATE_SPECS.map((spec) => {
      return renderMemoryTemplate(spec, created)
    })
    await Promise.all(
      templates.map((template) => {
        return atomicWriteFile(
          {
            filePath: join(dirPath, `${template.fileName}.md`),
            content: template.content,
          },
          logger,
        )
      }),
    )
    logger.info("bootstrapped memory directory", {
      memoryDir,
      fileCount: templates.length,
    })
  }

  return {
    getMemory,
    getMemoryEntries,
    updateMemory,
    listMemoryFiles,
    listMemoryFileNames,
    deleteMemory,
    bootstrapMemoryDir,
  }
}
