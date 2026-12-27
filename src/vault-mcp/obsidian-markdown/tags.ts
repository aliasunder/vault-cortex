// ── Tag names and frontmatter tags, as Obsidian's Tags view reads them ──────

/**
 * The regex character class of one tag-name character, as Obsidian 1.14.4
 * tests every tag name (its `getTags` and property editor) and ends a body
 * tag. It excludes:
 * - whitespace;
 * - the General Punctuation (U+2000–U+206F) and Supplemental Punctuation
 *   (U+2E00–U+2E7F) blocks;
 * - the ASCII characters ' ! " # $ % & ( ) * + , . : ; < = > ? @ [ \ ] ^ ` { | } ~
 * So `_`, `-`, `/`, letters, digits, emoji and other Unicode pass. The
 * body-tag tokenizer builds on the same class, so the two cannot drift.
 */
export const TAG_NAME_CHARACTER_CLASS =
  "[^\\u2000-\\u206F\\u2E00-\\u2E7F'!\"#$%&()*+,.:;<=>?@^`{|}~[\\]\\\\\\s]"

/** Matches a whole name of tag-name characters, without the leading `#`. */
const TAG_NAME_RE = new RegExp(`^${TAG_NAME_CHARACTER_CLASS}+$`)

/** Matches a name made of ASCII digits only, which Obsidian refuses as a tag
 *  (`#1984` is not a tag, `#y1984` is), with the same `\d` Obsidian uses. */
const DIGITS_ONLY_RE = /^\d+$/

/** Matches the `tags` property key in any letter case, as Obsidian looks it up. */
const TAGS_KEY_RE = /^tags$/i

/** True for a name made of ASCII digits only, which is never a tag. */
export const isDigitsOnlyName = (name: string): boolean => DIGITS_ONLY_RE.test(name)

/** True for a name that Obsidian's Tags view would list as a tag. */
export const isObsidianTagName = (name: string): boolean =>
  TAG_NAME_RE.test(name) && !isDigitsOnlyName(name)

/** Folds a tag's letter case by the rule Obsidian's Tags view uses to group
 *  spellings, so two spellings of one tag give the same text. The `fold_tag` SQL
 *  function uses the same rule. */
export const foldTag = (tag: string): string => tag.toLowerCase()

/** The first key spelled `tags` in any letter case, the only one Obsidian
 *  reads: a later `Tags` key is ignored even if the first one is empty. */
export const findTagsKey = (frontmatter: Record<string, unknown>): string | undefined =>
  Object.keys(frontmatter).find((key) => TAGS_KEY_RE.test(key))

/** The raw value under the key Obsidian reads tags from. */
const findTagsValue = (frontmatter: Record<string, unknown>): unknown => {
  const tagsKey = findTagsKey(frontmatter)
  return tagsKey ? frontmatter[tagsKey] : undefined
}

/** The entries of a `tags` value: a list's elements, or any other value as one
 *  entry. */
const listTagEntries = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [value]

/** One leading `#` is how a tag is written, not part of its name. */
export const removeLeadingHash = (text: string): string => {
  return text.startsWith("#") ? text.slice(1) : text
}

/** The tag name an entry carries: trimmed, then one leading `#` and one trailing
 *  `/` removed, as Obsidian removes them before testing the name. */
export const extractTagName = (entry: string): string => {
  const withoutHash = removeLeadingHash(entry.trim())
  return withoutHash.endsWith("/") ? withoutHash.slice(0, -1) : withoutHash
}

/**
 * The tags Obsidian's Tags view shows for a note's properties, as bare names
 * in document order. A repeated tag is kept once per occurrence, because
 * `listAllTags` in `search-queries.ts` picks the spelling it shows by
 * occurrence count. Reproduces
 * Obsidian 1.14.4's `parseFrontMatterTags` followed by `getTags`'s name test:
 * - the first key spelled `tags` in any letter case is read;
 * - a text value is one entry and a list keeps its text elements, trimmed;
 * - one leading `#` and one trailing `/` are removed;
 * - a name is kept only if `isObsidianTagName` accepts it.
 */
export const parseFrontmatterTags = (frontmatter: Record<string, unknown>): string[] =>
  listTagEntries(findTagsValue(frontmatter))
    .filter((entry) => typeof entry === "string")
    .map(extractTagName)
    .filter(isObsidianTagName)

/** Whether an entry of a `tags` value holds something Obsidian refuses as a
 *  tag: a value that is not text, or a name `isObsidianTagName` rejects. Null,
 *  empty text and a lone `#` or `/` count as empty, not refused. */
const isRefusedTagEntry = (entry: unknown): boolean => {
  if (entry === null) return false
  if (typeof entry !== "string") return true

  const tagName = extractTagName(entry)
  return tagName !== "" && !isObsidianTagName(tagName)
}

/** Whether Obsidian refuses an entry of this `tags` value as a tag, so
 *  `parseFrontmatterTags` leaves it out. An empty entry, or one that only loses
 *  its spaces, `#` or trailing `/`, is not refused. */
export const hasRefusedTagEntry = (value: unknown): boolean =>
  listTagEntries(value).some(isRefusedTagEntry)
