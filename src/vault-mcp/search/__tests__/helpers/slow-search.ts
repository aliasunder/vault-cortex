/** Tags in the slow note, and how often the slow search asks for the last of them. SQLite folds
 *  every tag of the note again for each one asked for, two million in all, which takes over a second
 *  on a development machine from an index that takes a fraction of one to build. */
const SLOW_NOTE_TAG_COUNT = 20_000
const SLOW_FILTER_TAG_COUNT = 100

export const SLOW_SEARCH_LAST_TAG = `slow${SLOW_NOTE_TAG_COUNT}x`

const slowNoteTags = Array.from(
  { length: SLOW_NOTE_TAG_COUNT },
  (_value, tagIndex) => `slow${tagIndex + 1}x`,
)

/** The note SLOW_SEARCH reads slowly. */
export const SLOW_NOTE = {
  path: "slow.md",
  content: `---\ntags: [${slowNoteTags.join(", ")}]\n---\nslowword\n`,
}

/** A search that is slow by its own filters once SLOW_NOTE is indexed. */
export const SLOW_SEARCH = {
  query: "slowword",
  filters: { tags: Array.from({ length: SLOW_FILTER_TAG_COUNT }, () => SLOW_SEARCH_LAST_TAG) },
}
