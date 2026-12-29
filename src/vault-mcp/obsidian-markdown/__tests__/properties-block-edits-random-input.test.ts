import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { parseFrontmatterAliases } from "../aliases.js"
import {
  parseNote,
  serializePropertiesBlock,
  UnsupportedPropertiesBlockError,
} from "../frontmatter.js"
import {
  mergePropertiesWithoutRewritingBlock,
  mergePropertiesIntoBlock,
} from "../properties-block-edits.js"
import { parseFrontmatterTags } from "../tags.js"
import { fixedRuns } from "./helpers/property-test-settings.js"
import { noteProperties } from "./helpers/random-properties.js"

/** The properties a merge should leave: the updates over the current ones,
 *  without the properties an update sets to null. */
const applyUpdates = (
  current: Readonly<Record<string, unknown>>,
  updates: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const merged = Object.entries({ ...current, ...updates })
  return Object.fromEntries(
    merged.filter(([name, value]) => value !== null || !Object.hasOwn(updates, name)),
  )
}

/** Current properties and an update of them. Some of the updated names are taken
 *  from the current properties, since random names alone would rarely match. */
const mergeCase = fc.tuple(noteProperties, noteProperties).chain(([current, newProperties]) => {
  return fc
    .tuple(fc.subarray(Object.keys(current)), fc.boolean())
    .map(([changedNames, removes]) => {
      const newValues = Object.values(newProperties)
      const changes = changedNames.map((name, nameIndex): [string, unknown] => {
        return [name, removes ? null : (newValues[nameIndex] ?? null)]
      })
      return { current, updates: { ...newProperties, ...Object.fromEntries(changes) } }
    })
})

/** A note's block with some of `spellings`, each holding its own name, and an
 *  update that sets some of them to `["new"]` or null. Both are in any order. */
const spellingCase = (spellings: readonly string[]) => {
  return fc.record({
    textBeforeBody: fc.shuffledSubarray([...spellings]).map((noteSpellings) => {
      const propertyLines = noteSpellings.map((name) => `${name}: [${name}]\n`)
      return `---\n${propertyLines.join("")}lead: 007\n---\n`
    }),
    updates: fc
      .uniqueArray(fc.tuple(fc.constantFrom(...spellings), fc.constantFrom(["new"], null)), {
        minLength: 1,
        selector: ([name]) => name,
      })
      .map((entries): Record<string, unknown> => Object.fromEntries(entries)),
  })
}

/** The merged text, or null when the update is refused as unclear on a note with
 *  two spellings. */
const mergeUnlessUnclear = (
  params: Parameters<typeof mergePropertiesIntoBlock>[0],
): string | null => {
  try {
    return mergePropertiesIntoBlock(params)
  } catch (error) {
    if (error instanceof UnsupportedPropertiesBlockError && error.kind === "two-spellings") {
      return null
    }
    throw error
  }
}

describe("mergePropertiesIntoBlock on random properties", () => {
  it("writes a block that reads back as the current properties with the updates applied", async () => {
    await fc.assert(
      fc.property(mergeCase, ({ current, updates }) => {
        const merged = mergePropertiesIntoBlock({
          textBeforeBody: serializePropertiesBlock(current),
          updates,
        })

        const expected = applyUpdates(current, updates)
        const readBack = parseNote(merged)

        expect(readBack).toEqual({ data: expected, content: "" })
        // toEqual ignores the order of an object's keys
        expect(Object.keys(readBack.data)).toEqual(Object.keys(expected))
      }),
      fixedRuns(300),
    )
  })
})

describe("mergePropertiesWithoutRewritingBlock on random properties", () => {
  it("returns the text mergePropertiesIntoBlock returns, wherever it does not decline", async () => {
    await fc.assert(
      fc.property(mergeCase, ({ current, updates }) => {
        const textBeforeBody = serializePropertiesBlock(current)
        fc.pre(textBeforeBody !== "")
        const editedText = mergePropertiesWithoutRewritingBlock({ textBeforeBody, updates })
        fc.pre(editedText !== undefined)

        expect(editedText).toBe(mergePropertiesIntoBlock({ textBeforeBody, updates }))
      }),
      fixedRuns(300),
    )
  })
})

describe.each([
  {
    property: "tags",
    spellings: ["tags", "Tags", "TAGS"],
    readProperty: parseFrontmatterTags,
  },
  {
    property: "aliases",
    spellings: ["aliases", "Aliases", "ALIASES"],
    readProperty: parseFrontmatterAliases,
  },
])("mergePropertiesIntoBlock on random spellings of $property", ({ spellings, readProperty }) => {
  it("leaves the update's new value as the one that is read, or none when it only removes", async () => {
    await fc.assert(
      fc.property(spellingCase(spellings), ({ textBeforeBody, updates }) => {
        const merged = mergeUnlessUnclear({ textBeforeBody, updates })
        fc.pre(merged !== null)

        const hasNewValue = Object.values(updates).some((value) => value !== null)
        expect(readProperty(parseNote(merged).data)).toEqual(hasNewValue ? ["new"] : [])
      }),
      fixedRuns(1000),
    )
  })

  it("changes nothing when the same update is sent again", async () => {
    await fc.assert(
      fc.property(spellingCase(spellings), ({ textBeforeBody, updates }) => {
        const merged = mergeUnlessUnclear({ textBeforeBody, updates })
        fc.pre(merged !== null)

        // Two new values can leave a note with two spellings, where the repeat
        // is refused. A refusal writes nothing.
        const mergedAgain = mergeUnlessUnclear({ textBeforeBody: merged, updates }) ?? merged
        expect(mergedAgain).toBe(merged)
      }),
      fixedRuns(1000),
    )
  })
})
