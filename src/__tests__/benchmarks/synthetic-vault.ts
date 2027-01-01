/**
 * A deterministic synthetic vault for the benchmarks.
 * - Each note has a properties block, headings, paragraphs, wikilinks and
 *   markdown links to other notes, body tags, a callout, and Tasks-plugin
 *   tasks with dates and priorities, so indexing runs every parser it runs on
 *   a real vault.
 * - A seeded generator picks the words and links, so every run builds the
 *   same vault and the benchmarks compare like with like.
 */

export type SyntheticNote = Readonly<{ path: string; title: string; rawContent: string }>

const WORDS = [
  "project",
  "meeting",
  "roadmap",
  "budget",
  "travel",
  "itinerary",
  "lessons",
  "principles",
  "routine",
  "sleep",
  "reading",
  "garden",
  "recipe",
  "database",
  "migration",
  "release",
  "feedback",
  "interview",
  "quarterly",
  "review",
  "health",
  "workout",
  "journal",
  "idea",
  "research",
  "paper",
  "summary",
  "decision",
  "risk",
  "deadline",
  "customer",
  "support",
  "architecture",
  "search",
  "memory",
  "embedding",
  "vector",
  "keyword",
  "ranking",
  "obsidian",
] as const

const FOLDERS = ["Projects", "Areas/Health", "Areas/Work", "Resources", "Daily Notes"] as const
const TAGS = ["project", "idea", "review", "health", "work/meeting", "work/planning"] as const
const PRIORITIES = ["⏫", "🔼", "🔽", ""] as const

/** Mulberry32: a small seeded PRNG, good enough to spread words and links. */
const createRandom = (seed: number): (() => number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const pick = <T>(random: () => number, items: readonly T[]): T => {
  const item = items[Math.floor(random() * items.length)]

  if (item === undefined) throw new Error("pick from an empty list")

  return item
}

const sentence = (random: () => number, wordCount: number): string => {
  const words: string[] = Array.from({ length: wordCount }, () => pick(random, WORDS))
  const first = words[0] ?? ""
  words[0] = first.charAt(0).toUpperCase() + first.slice(1)
  return `${words.join(" ")}.`
}

const twoDigits = (value: number): string => String(value).padStart(2, "0")

const dateInJanuary = (random: () => number): string =>
  `2026-01-${twoDigits(1 + Math.floor(random() * 28))}`

const noteTitle = (index: number): string => `Note ${String(index).padStart(4, "0")}`

const notePath = (index: number): string =>
  `${FOLDERS[index % FOLDERS.length] ?? "Projects"}/${noteTitle(index)}.md`

const buildNote = (index: number, noteCount: number, random: () => number): SyntheticNote => {
  const title = noteTitle(index)
  const linkTarget = (): number => Math.floor(random() * noteCount)
  const sections: string[] = []

  for (let section = 0; section < 4; section++) {
    const paragraphs: string[] = [`## ${sentence(random, 3).slice(0, -1)}`, ""]
    for (let paragraph = 0; paragraph < 3; paragraph++) {
      const words = Array.from({ length: 6 }, () => sentence(random, 8)).join(" ")
      const wikilink = `[[${noteTitle(linkTarget())}]]`
      const aliasLink = `[[${noteTitle(linkTarget())}#Summary|see summary]]`
      const mdLink = `[details](${encodeURI(notePath(linkTarget()))})`
      paragraphs.push(`${words} See ${wikilink}, ${aliasLink} and ${mdLink} #${pick(random, TAGS)}`)
      paragraphs.push("")
    }
    for (let task = 0; task < 3; task++) {
      const done = random() < 0.3
      const status = done ? "x" : " "
      const priority = pick(random, PRIORITIES)
      const due = `📅 ${dateInJanuary(random)}`
      const doneDate = done ? ` ✅ ${dateInJanuary(random)}` : ""
      paragraphs.push(
        `- [${status}] ${sentence(random, 5).slice(0, -1)} ${priority} ${due}${doneDate}`.replace(
          /  +/g,
          " ",
        ),
      )
    }
    paragraphs.push("")
    sections.push(paragraphs.join("\n"))
  }

  const related = [noteTitle(linkTarget()), noteTitle(linkTarget())]
  const rawContent = [
    "---",
    `title: ${title}`,
    `tags: [${pick(random, TAGS)}, ${pick(random, TAGS)}]`,
    `related: ["[[${related[0] ?? ""}]]", "[[${related[1] ?? ""}]]"]`,
    `status: ${pick(random, ["active", "archived", "draft"] as const)}`,
    `created: ${dateInJanuary(random)}T09:00:00-07:00`,
    "---",
    "",
    "> [!info] Scope of this note",
    `> ${sentence(random, 10)}`,
    "",
    `# ${title}`,
    "",
    sentence(random, 20),
    "",
    ...sections,
  ].join("\n")

  return { path: notePath(index), title, rawContent }
}

/** Builds `noteCount` notes whose links point at one another. */
export const buildSyntheticVault = (noteCount: number, seed = 42): SyntheticNote[] => {
  const random = createRandom(seed)
  return Array.from({ length: noteCount }, (_, index) => buildNote(index, noteCount, random))
}
