/** Fixed-seed random properties blocks for the in-place block edits: every
 *  quoting style, nested lists and mappings, anchored and tagged keys, number
 *  forms a parse loses, and comments above, beside and below the values. */

/** The link every generated text value holds, so a move can be checked on it. */
export const GENERATED_LINK = "[[Old]]"

type GeneratedProperty = { name: string; ownText: string }

export type GeneratedBlock = {
  /** The text before a note's body, `---` lines included. */
  textBeforeBody: string
  properties: GeneratedProperty[]
  /** The comments that have a line of their own. Each one is unique. */
  ownLineComments: string[]
}

export type RandomSource = {
  chance: (probability: number) => boolean
  pick: <Choice>(choices: readonly Choice[]) => Choice
}

export const createRandomSource = (initialSeed: number): RandomSource => {
  // A linear congruential generator, so a failing block can be generated again
  let seed = initialSeed
  const next = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) / 2 ** 24
  }
  return {
    chance: (probability) => next() < probability,
    pick: (choices) => {
      const choice = choices[Math.floor(next() * choices.length)]

      if (choice === undefined) throw new Error("pick needs at least one choice")
      return choice
    },
  }
}

const KEYS = [
  { source: "status", name: "status" },
  { source: "'quoted key'", name: "quoted key" },
  { source: "7", name: "7" },
  { source: "&anchor anchored", name: "anchored" },
  { source: "!!str tagged", name: "tagged" },
  { source: "tags", name: "tags" },
  { source: "due", name: "due" },
] as const

const TEXTS = [
  GENERATED_LINK,
  `see ${GENERATED_LINK} now`,
  `${GENERATED_LINK} it's`,
  `${GENERATED_LINK} "quoted"`,
  `é ${GENERATED_LINK} 🎉`,
  `${GENERATED_LINK}: x`,
  `${GENERATED_LINK} # y`,
] as const

/** Matches a text YAML cannot read without quotes: one that opens with `[`, or
 *  holds `: ` or ` #`. */
const NEEDS_QUOTES = /^\[|: | #/

const OTHER_VALUES = [
  "007",
  "1.0",
  "0x1F",
  "12345678901234567890",
  "1e400",
  "true",
  "~",
  "",
  "2026-01-01",
  "'x'",
  "[a, 007]",
  "{k: 1.0}",
] as const

/** Builds the block a random source describes. No value is written as `|+`,
 *  whose trailing blank lines change with the lines around it. */
export const generatePropertiesBlock = (random: RandomSource): GeneratedBlock => {
  const { chance, pick } = random
  const ownLineComments: string[] = []

  const addOwnLineComment = (indent: string): string => {
    const comment = `# note ${ownLineComments.length}`
    ownLineComments.push(comment)
    return `${indent}${comment}\n`
  }
  const sideComment = (): string => (chance(0.3) ? pick([" # beside", "   # beside | done"]) : "")

  /** A text value's source after the key or the dash, without its line break. */
  const textSource = (indent: string): string => {
    const text = pick(TEXTS)
    const inner = `${indent}  `
    const doubleQuoted = JSON.stringify(text)

    switch (pick(["double", "single", "plain", "literal", "folded", "double on lines"])) {
      case "double":
        return `${doubleQuoted}${sideComment()}`
      case "single":
        return `'${text.replaceAll("'", "''")}'${sideComment()}`
      case "plain":
        return `${NEEDS_QUOTES.test(text) ? doubleQuoted : text}${sideComment()}`
      case "literal":
        return `|-${sideComment()}\n${inner}${text}\n${inner}second line`
      case "folded":
        return `>${sideComment()}\n${inner}${text}\n${inner}then # more`
      default:
        return `"first\n${inner}${doubleQuoted.slice(1, -1)}\n${inner}last"${sideComment()}`
    }
  }

  /** A value's source after the colon, with its last line break. Only a value
   *  that ends its property gets a comment below it, because a comment above
   *  more of the property's value is part of that value. */
  const valueSource = (params: {
    indent: string
    depth: number
    endsProperty: boolean
  }): string => {
    const { indent, depth, endsProperty } = params
    const kind = pick(["text", "other", "other", "list", "mapping"])

    if (kind === "text") return ` ${textSource(indent)}\n`
    if (kind === "other" || depth > 2) return ` ${pick(OTHER_VALUES)}${sideComment()}\n`

    const childIndent = pick([`${indent}  `, `${indent}    `])
    const childCount = pick([1, 2, 3])

    if (kind === "list") {
      // YAML lets a property's list sit at the property's own indentation
      const itemIndent = pick([indent, childIndent])
      const items = Array.from({ length: childCount }, () => {
        return `${itemIndent}- ${textSource(itemIndent)}\n`
      })
      const commentBelow = endsProperty && chance(0.3) ? addOwnLineComment(itemIndent) : ""
      return `${sideComment()}\n${items.join("")}${commentBelow}`
    }
    const properties = Array.from({ length: childCount }, (_, childIndex) => {
      const childValue = valueSource({
        indent: childIndent,
        depth: depth + 1,
        endsProperty: endsProperty && childIndex === childCount - 1,
      })
      return `${childIndent}n${childIndex}:${childValue}`
    })
    return `${sideComment()}\n${properties.join("")}`
  }

  const linesBetween = (): string => {
    return `${chance(0.3) ? "\n" : ""}${chance(0.5) ? addOwnLineComment("") : ""}`
  }

  const sections = KEYS.filter(() => chance(0.6)).map(({ source, name }) => {
    const linesAbove = linesBetween()
    const value = valueSource({ indent: "", depth: 0, endsProperty: true })
    return { linesAbove, name, source: `${source}:${value}` }
  })
  const blockLines = sections.map((section) => `${section.linesAbove}${section.source}`).join("")
  return {
    textBeforeBody: `---\n${blockLines}${linesBetween()}---\n`,
    properties: sections.map(({ name, source }) => ({ name, ownText: source })),
    ownLineComments,
  }
}
