// ── Body tags, read the way Obsidian's Tags view reads them ────────────────

import { parseObsidianMarkdown } from "./obsidian-remark-parser.js"
import type { ParsedNode } from "./remark-parse-types.js"
import { isObsidianTagName, TAG_NAME_CHARACTER_CLASS } from "./tags.js"

/** Matches what every body tag starts with: `#`, any digits, and a tag-name
 *  character that is not a digit, since a name of digits only is never a tag.
 *  The character class takes digits too, so the lookahead refuses one there
 *  and `#1984` does not match. */
const TAG_CANDIDATE_RE = new RegExp(`#\\d*(?!\\d)${TAG_NAME_CHARACTER_CLASS}`)

/** True when the text holds a `#` that could start a tag. Text without one
 *  has no tags. */
export const hasTagCandidate = (text: string): boolean => TAG_CANDIDATE_RE.test(text)

/** A tag written in a note's body, with the place in the body where its name
 *  starts, after the `#`. A trailing `/` that belongs to the tag's text
 *  but not to its name comes right after the name. */
export type BodyTag = Readonly<{ name: string; nameStart: number }>

/** The name the Tags view lists for a raw tag name: one trailing `/` removed. */
const stripOneTrailingSlash = (rawName: string): string =>
  rawName.endsWith("/") ? rawName.slice(0, -1) : rawName

/** The tags in the tree, in the order Obsidian's metadata lists them: document
 *  order, except that an inline footnote's tags come after every tag outside
 *  one. A footnote nested in a footnote keeps its place. */
const collectTags = (root: ParsedNode): BodyTag[] => {
  const tags: BodyTag[] = []
  const deferredFootnotes: ParsedNode[] = []

  // Both walks fill the arrays above in visiting order, so they mutate them
  const walk = (node: ParsedNode, insideFootnote: boolean): void => {
    // The tag tokenizer always sets a non-empty value, and the parser gives every
    // node a position, so the check only narrows the optional fields
    if (node.type === "tag" && node.value && node.position) {
      const name = stripOneTrailingSlash(node.value)
      const nameStart = node.position.start.offset + 1

      if (isObsidianTagName(name)) tags.push({ name, nameStart })
      return
    }

    if (node.type === "inlineFootnote" && !insideFootnote) {
      deferredFootnotes.push(node)
      return
    }

    for (const child of node.children ?? []) walk(child, insideFootnote)
  }

  walk(root, false)

  for (const footnote of deferredFootnotes) {
    for (const child of footnote.children ?? []) walk(child, true)
  }

  return tags
}

/**
 * The tags Obsidian's Tags view lists for a note's body, one per occurrence, in
 * the order Obsidian's metadata lists them. Reproduces Obsidian 1.14.4's
 * body-tag parsing followed by `getTags`'s name test:
 * - a `#tag` counts at the start of a block's inline content, after
 *   whitespace or right after another inline token (`**b**#tag`), never
 *   after plain text (`foo#bar`);
 * - code, HTML, math, wikilinks, link destinations and URLs are skipped,
 *   while `%% %%` comments, link text and footnotes are read;
 * - one trailing `/` is removed, and a name left empty or made of digits
 *   only is dropped.
 * The frontmatter must already be split off; pass the body alone.
 */
export const locateBodyTags = (body: string): BodyTag[] => {
  if (!hasTagCandidate(body)) return []
  return collectTags(parseObsidianMarkdown(body, { needsInlineParse: hasTagCandidate }))
}

/** The names of the tags `locateBodyTags` finds, in the same order. */
export const parseBodyTags = (body: string): string[] => {
  return locateBodyTags(body).map(({ name }) => name)
}
